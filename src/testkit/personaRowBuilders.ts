/**
 * Row-building primitives: members and their identity, clubs, payments and
 * the money ledgers, events and registrations, scheduled-job runs and
 * reconciliation issues.
 *
 * Single source for the member-plus-supporting-rows inserts. The test
 * fixtures (tests/fixtures/factories.ts) re-export these, and the persona
 * harness composes them, so a persona's row shape is identical whether it is
 * instantiated in-process for a test or seeded into the dev database for a
 * browser session. There is exactly one implementation of each insert.
 *
 * Lives under src/testkit/ (permanent test scaffolding) because it is one of
 * the src subtrees the convention gate allowlists for raw inline `.prepare(`
 * (src/testkit/ and src/dev-bootstrap/). As permanent test infrastructure it
 * is excluded from the production image at build time but is never
 * source-deleted at cutover.
 *
 * Each builder inserts one row with sensible defaults and returns the inserted
 * id. Pass overrides to customize only the fields a caller cares about. No
 * config or environment dependency: every builder takes an explicit db handle
 * and plain arguments, so importing this module never loads the config
 * singleton ahead of a test's environment setup.
 */
import BetterSqlite3 from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { auditTopicFor } from '../services/auditTopics';
import { eventNameOfTag, newsAddress } from '../services/newsAddress';

// Every default timestamp is one second before the insert, read per call
// rather than once at load. Readers compare stored times with the clock (admin
// windows ending now, staleness sweeps, token expiry), and a fixed date falls
// outside every such window, so a seeded row would silently test nothing; a
// long-running dev server reseeding personas needs the current time too. The
// second's lead keeps a seeded row strictly earlier than anything the code
// under test then writes, because latest-row reads and the ledgers' later-stamp
// guard would otherwise see a same-millisecond tie.
function nowIso(): string {
  return new Date(Date.now() - 1000).toISOString();
}
const SYS = 'system';

let _counter = 0;
/**
 * Unique test-row id. The crypto-random suffix is what makes the id unique -- it
 * is generated the same way the application generates its own row ids, so an id
 * never collides even when a second process (the live E2E dev server) writes the
 * same database or the test module's counter restarts. The counter prefix
 * carries no uniqueness guarantee on its own; it only keeps ids readable and in
 * insertion order under a lexical sort.
 */
export function uid(): string {
  return `${(++_counter).toString().padStart(4, '0')}_${randomUUID().replace(/-/g, '')}`;
}

// ── Member ────────────────────────────────────────────────────────────────────

export interface MemberOverrides {
  id?: string;
  slug?: string;
  login_email?: string;
  real_name?: string;
  /** The recorded name parts. Omit both and they are derived from real_name by
   *  taking the last word as the family name, which is what the platform used
   *  to guess everywhere, so a caller that only supplies a full name keeps the
   *  behaviour it had. Supply them explicitly to exercise a name the guess gets
   *  wrong: two surnames, a particle, or a single-word legal name. */
  family_name?: string | null;
  given_names?: string | null;
  display_name?: string;
  city?: string | null;
  region?: string | null;
  country?: string | null;
  password_hash?: string;
  email_verified_at?: string | null;
  is_admin?: 0 | 1;
  is_system?: 0 | 1;
  is_board?: 0 | 1;
  is_hof?: 0 | 1;
  hof_inducted_year?: number | null;
  bap_inducted_year?: number | null;
  is_bap?: 0 | 1;
  is_deceased?: 0 | 1;
  deceased_at?: string | null;
  deleted_at?: string | null;
  deletion_requested_at?: string | null;
  deletion_grace_expires_at?: string | null;
  personal_data_purged_at?: string | null;
  show_competitive_results?: 0 | 1;
  show_first_competition_year?: 0 | 1;
  gender?: 'male' | 'female' | 'undisclosed' | null;
  show_gender?: 0 | 1;
  legacy_member_id?: string | null;
  historical_person_id?: string | null;
  bylaws_agreed_at?: string | null;
  first_competition_year?: number | null;
  bio?: string;
  birth_date?: string | null;
  searchable?: 0 | 1;
  password_version?: number;
  /** The hashing scheme the stored hash was made under. The schema default by
   *  default; set it lower to seed a hash the next sign-in must re-derive. */
  password_hash_version?: number;
  stripe_customer_id?: string | null;
  email_status?: 'ok' | 'bounced' | 'complained' | 'suppressed';
  whatsapp?: string | null;
  whatsapp_visible?: 0 | 1;
  phone?: string | null;
  phone_visible?: 0 | 1;
  /** Who sees the login address on the profile: its owner only, or every
   *  signed-in member. The schema default keeps it private. */
  email_visibility?: 'private' | 'members';
  /** Last successful sign-in. Null by default, matching an account that has
   *  never signed in; set it to age a member for a sign-in-recency rule. */
  last_login_at?: string | null;
  /** Account creation stamp. The insert time by default; set it where a rule
   *  measures from account age, such as an administrator who has yet to sign in. */
  created_at?: string;
  /** A restriction: set, the account cannot sign in. `restricted_until` is the
   *  day a board suspension lifts by itself; an administrator's own restriction
   *  has none. The database refuses the other three without `restricted_at`. */
  restricted_at?: string | null;
  restricted_by?: string | null;
  restriction_reason?: string | null;
  restricted_until?: string | null;
  /**
   * Membership is an authorization level: an account is pending until every
   * onboarding task completes, and only a member reaches member capabilities
   * or has a profile page. A factory member is therefore a MEMBER by default
   * (three completed task rows); pass 'none' to build a pending registrant
   * and seed task states explicitly with insertOnboardingTask.
   */
  onboarding?: 'complete' | 'none';
}

export function insertMember(db: BetterSqlite3.Database, o: MemberOverrides = {}): string {
  const id      = o.id            ?? `member-test-${uid()}`;
  const slug    = o.slug          ?? `test_user_${uid()}`;
  const name    = o.real_name     ?? 'Test User';
  const display = o.display_name  ?? name;
  // Derived only when the caller supplied neither part. The split is a
  // last-word guess, so a fixture that passes only a full name still gets a
  // given and a family name.
  const nameWords  = name.trim().split(/\s+/).filter(Boolean);
  const derivedFamily = nameWords.length > 1 ? nameWords[nameWords.length - 1] : null;
  const derivedGiven  = nameWords.length > 1
    ? nameWords.slice(0, -1).join(' ')
    : (nameWords[0] ?? null);
  const familyName = o.family_name !== undefined ? o.family_name : derivedFamily;
  const givenNames = o.given_names !== undefined ? o.given_names : derivedGiven;
  const purged   = o.personal_data_purged_at ?? null;
  const isSystem = (o.is_system ?? 0) === 1;

  // Three-branch credential-state invariant: live, purged, or system-member.
  // Purged and system-member rows both have all credential fields NULL.
  const noCredentials    = isSystem || !!purged;
  const email            = noCredentials ? null : (o.login_email ?? `test-${uid()}@example.com`);
  const emailNormalized  = email ? email.toLowerCase() : null;
  const emailVerifiedAt  = noCredentials ? null : (o.email_verified_at !== undefined ? o.email_verified_at : nowIso());
  const passwordHash     = noCredentials ? null : (o.password_hash ?? '[TEST_HASH]');
  const passwordChanged  = noCredentials ? null : nowIso();

  if (o.legacy_member_id) {
    const existing = db.prepare(`SELECT 1 FROM legacy_members WHERE legacy_member_id = ?`).get(o.legacy_member_id);
    if (!existing) {
      insertLegacyMember(db, { legacy_member_id: o.legacy_member_id });
    }
  }

  if (o.historical_person_id) {
    const existing = db.prepare(`SELECT 1 FROM historical_persons WHERE person_id = ?`).get(o.historical_person_id);
    if (!existing) {
      insertHistoricalPerson(db, { person_id: o.historical_person_id, person_name: name });
    }
  }

  db.prepare(`
    INSERT INTO members (
      id, slug,
      login_email, login_email_normalized, email_verified_at, email_status,
      password_hash, password_changed_at, password_version, password_hash_version,
      family_name, given_names, real_name, display_name, display_name_normalized,
      bio, birth_date, city, region, country,
      is_admin, is_system, is_board, is_hof, hof_inducted_year, is_bap, bap_inducted_year, is_deceased, deceased_at,
      searchable,
      deleted_at, deletion_requested_at, deletion_grace_expires_at, personal_data_purged_at,
      show_competitive_results, show_first_competition_year, gender, show_gender, legacy_member_id, historical_person_id, first_competition_year,
      stripe_customer_id, whatsapp, whatsapp_visible, phone, phone_visible, email_visibility, last_login_at,
      bylaws_agreed_at,
      restricted_at, restricted_by, restriction_reason, restricted_until,
      created_at, created_by, updated_at, updated_by, version
    ) VALUES (?, ?, ?, ?, ?,?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `).run(
    id, slug,
    email, emailNormalized, emailVerifiedAt, o.email_status ?? 'ok',
    passwordHash, passwordChanged, o.password_version ?? 1, o.password_hash_version ?? 1,
    familyName, givenNames, name, display, display.toLowerCase(),
    // Location defaults are a LEGAL member state under the live rules: the
    // canonical picker country plus a real state code, since region is
    // required for the USA. A factory member must satisfy the same
    // invariants the production write path enforces.
    o.bio ?? '', o.birth_date ?? null, o.city === null ? null : (o.city ?? 'Testville'),
    o.region === null ? null : (o.region ?? 'CO'),
    o.country === null ? null : (o.country ?? 'United States'),
    o.is_admin ?? 0, o.is_system ?? 0, o.is_board ?? 0, o.is_hof ?? 0, o.hof_inducted_year ?? null, o.is_bap ?? 0, o.bap_inducted_year ?? null, o.is_deceased ?? 0, o.deceased_at ?? null,
    o.searchable ?? 1,
    o.deleted_at ?? null, o.deletion_requested_at ?? null, o.deletion_grace_expires_at ?? null, purged,
    o.show_competitive_results ?? 1, o.show_first_competition_year ?? 1, o.gender ?? null, o.show_gender ?? 0, o.legacy_member_id ?? null, o.historical_person_id ?? null, o.first_competition_year ?? null,
    o.stripe_customer_id ?? null,
    o.whatsapp ?? null, o.whatsapp_visible ?? 0,
    o.phone ?? null, o.phone_visible ?? 0, o.email_visibility ?? 'private',
    o.last_login_at ?? null,
    // NULL like a persona, which never registers; a member who registered
    // through the form carries the moment they ticked the bylaws box.
    o.bylaws_agreed_at ?? null,
    o.restricted_at ?? null, o.restricted_by ?? null, o.restriction_reason ?? null, o.restricted_until ?? null,
    o.created_at ?? nowIso(), SYS, nowIso(), SYS,
  );
  if ((o.onboarding ?? 'complete') === 'complete') {
    completeOnboarding(db, id);
  }
  return id;
}

/** A recorded IFPA board decision on a member, as an administrator records it.
 *  The row alone: the restriction a suspension puts on the account is the
 *  member row's own columns. */
export function insertMembershipDisciplineDecision(
  db: BetterSqlite3.Database,
  o: {
    member_id: string;
    outcome?: 'suspended' | 'expelled' | 'other_sanction' | 'no_action';
    notice_date?: string;
    hearing_date?: string;
    decision_date?: string;
    suspended_until?: string | null;
    decided_by?: string;
    reason?: string;
    created_by?: string;
    notice_reasons?: string;
    member_response?: string | null;
  },
): string {
  const id = `discipline-test-${uid()}`;
  const outcome = o.outcome ?? 'other_sanction';
  db.prepare(`
    INSERT INTO membership_discipline_decisions (
      id, created_at, created_by, member_id, decided_by, outcome,
      notice_date, hearing_date, decision_date, suspended_until, reason,
      notice_reasons, member_response
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, nowIso(), o.created_by ?? SYS, o.member_id, o.decided_by ?? 'IFPA board', outcome,
    o.notice_date ?? '2020-01-01', o.hearing_date ?? '2020-01-10',
    o.decision_date ?? '2020-02-01',
    outcome === 'suspended' ? (o.suspended_until ?? '2020-03-01') : null,
    o.reason ?? 'Test decision',
    o.notice_reasons ?? 'Test notice reasons',
    o.member_response ?? null,
  );
  return id;
}

// ── Tag ───────────────────────────────────────────────────────────────────────

export interface TagOverrides {
  id?: string;
  tag_normalized?: string;
  tag_display?: string;
  standard_type?: string;
}

export function insertTag(db: BetterSqlite3.Database, o: TagOverrides = {}): string {
  const id         = o.id             ?? `tag-test-${uid()}`;
  const normalized = o.tag_normalized ?? `#event_test_${uid()}`;
  const display    = o.tag_display    ?? normalized;
  db.prepare(`
    INSERT INTO tags (id, tag_normalized, tag_display, is_standard, standard_type, created_at, created_by, updated_at, updated_by, version)
    VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, 1)
  `).run(id, normalized, display, o.standard_type ?? 'event', nowIso(), SYS, nowIso(), SYS);
  return id;
}

// A member-created tag: no standard type, so it never auto-links a club or an
// event gallery. The uploader marker (`#by_<slug>`) and `#curated` are this kind
// of row too, which is why the normalized form is always caller-supplied.
export interface FreeformTagOverrides {
  id?: string;
  tag_normalized?: string;
  tag_display?: string;
}

export function insertFreeformTag(db: BetterSqlite3.Database, o: FreeformTagOverrides = {}): string {
  const id         = o.id             ?? `tag-test-${uid()}`;
  const normalized = o.tag_normalized ?? `#freeform_test_${uid()}`;
  const display    = o.tag_display    ?? normalized;
  db.prepare(`
    INSERT INTO tags (id, tag_normalized, tag_display, is_standard, standard_type, created_at, created_by, updated_at, updated_by, version)
    VALUES (?, ?, ?, 0, NULL, ?, ?, ?, ?, 1)
  `).run(id, normalized, display, nowIso(), SYS, nowIso(), SYS);
  return id;
}

// Applies a tag to a media item. tag_display is denormalized at insert time from
// the tag row, matching the production write path.
export function attachMediaTag(
  db: BetterSqlite3.Database,
  mediaId: string,
  tagId: string,
): string {
  const row = db.prepare(`SELECT tag_display FROM tags WHERE id = ?`).get(tagId) as
    | { tag_display: string }
    | undefined;
  if (!row) throw new Error(`attachMediaTag: no tag row for id ${tagId}`);
  const id = `mt-test-${uid()}`;
  db.prepare(`
    INSERT INTO media_tags (id, created_at, created_by, updated_at, updated_by, version, media_id, tag_id, tag_display)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
  `).run(id, nowIso(), SYS, nowIso(), SYS, mediaId, tagId, row.tag_display);
  return id;
}

// ── Member named gallery ──────────────────────────────────────────────────────
//
// Seeds a member-owned named gallery (is_default=0, so it is a deliberately
// named gallery rather than the auto-default Personal Gallery). The gallery's
// sole criteria tag is the owner's `#by_<slug>` uploader tag, so anything that
// member uploads resolves into it through the standard tag-AND query. The
// uploader tag is freeform (is_standard=0); insertTag only produces standard
// tags, so the tag is inlined here.
export interface PersonaNamedGalleryOverrides {
  galleryId: string;
  ownerMemberId: string;
  ownerSlug: string;
  name: string;
  description?: string;
}

export function insertPersonaNamedGallery(
  db: BetterSqlite3.Database,
  o: PersonaNamedGalleryOverrides,
): string {
  const byTag = `#by_${o.ownerSlug}`;
  // The uploader tag may already exist (a prior upload flow, or a prior seed not
  // yet torn down): reuse it, otherwise create it freeform (is_standard=0).
  const existingTag = db.prepare(`SELECT id FROM tags WHERE tag_normalized = ?`).get(byTag) as
    | { id: string }
    | undefined;
  const byTagId = existingTag?.id ?? `tag-by-${o.ownerSlug}`;
  if (!existingTag) {
    db.prepare(`
      INSERT INTO tags (id, tag_normalized, tag_display, is_standard, standard_type, created_at, created_by, updated_at, updated_by, version)
      VALUES (?, ?, ?, 0, NULL, ?, ?, ?, ?, 1)
    `).run(byTagId, byTag, byTag, nowIso(), SYS, nowIso(), SYS);
  }

  db.prepare(`
    INSERT INTO member_galleries (
      id, created_at, created_by, updated_at, updated_by, version,
      owner_member_id, name, description, is_default
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, 0)
  `).run(o.galleryId, nowIso(), SYS, nowIso(), SYS, o.ownerMemberId, o.name, o.description ?? '');

  db.prepare(`
    INSERT INTO member_gallery_tags (gallery_id, tag_id, created_at, created_by)
    VALUES (?, ?, ?, ?)
  `).run(o.galleryId, byTagId, nowIso(), SYS);

  // The gallery is seeded empty: its media is created by a real click-through
  // upload in the end-to-end test, so the upload path is genuinely exercised
  // rather than faked with a pre-inserted row that has no media-store bytes.
  return o.galleryId;
}

// ── Legacy member (three-table design: members + legacy_members + historical_persons) ─
//
// Row in legacy_members table — the imported-legacy-account entity.
// Returns the legacy_member_id (PK).
// ---------------------------------------------------------------------------
export interface LegacyMemberOverrides {
  legacy_member_id?: string;
  legacy_user_id?: string | null;
  legacy_email?: string | null;
  legacy_email2?: string | null;
  legacy_email3?: string | null;
  real_name?: string | null;
  display_name?: string | null;
  city?: string | null;
  region?: string | null;
  country?: string | null;
  bio?: string | null;
  birth_date?: string | null;
  street_address?: string | null;
  postal_code?: string | null;
  ifpa_join_date?: string | null;
  first_competition_year?: number | null;
  is_hof?: 0 | 1;
  is_bap?: 0 | 1;
  legacy_is_admin?: 0 | 1;
  // Paid-tier history derived from the legacy billing records. Both default to
  // 0, the state of a row the derivation has not marked.
  legacy_ever_paid_tier2?: 0 | 1;
  legacy_ever_paid_tier1_lifetime?: 0 | 1;
  // A Tier 1 Annual membership still running at cutover; defaults to 0.
  legacy_tier1_annual_active_at_cutover?: 0 | 1;
  // A director on the current legacy board roster at cutover; defaults to 0.
  legacy_was_board_at_cutover?: 0 | 1;
  import_source?: string | null;
  claimed_by_member_id?: string | null;
  claimed_at?: string | null;
}

export function insertLegacyMember(db: BetterSqlite3.Database, o: LegacyMemberOverrides = {}): string {
  const legacyId = o.legacy_member_id ?? `legmem-${uid()}`;
  // An explicit null real_name is a genuine imported shape, not an omission: a
  // mirror-derived import carries the roster display name and leaves the legal
  // name unset until the member export supersedes it, so the factory has to be
  // able to build that row rather than silently substituting a name.
  const name     = o.real_name === undefined ? 'Legacy Member' : o.real_name;
  const display  = o.display_name ?? name ?? 'Legacy Member';
  // Upsert: an earlier insertHistoricalPerson or insertMember may have
  // auto-created a stub legacy_members row; replace with this fuller row.
  db.prepare(`
    INSERT INTO legacy_members (
      legacy_member_id,
      legacy_user_id, legacy_email, legacy_email2, legacy_email3,
      real_name, display_name, display_name_normalized,
      city, region, country,
      bio, birth_date, street_address, postal_code,
      ifpa_join_date, first_competition_year,
      is_hof, is_bap, legacy_is_admin,
      legacy_ever_paid_tier2, legacy_ever_paid_tier1_lifetime,
      legacy_tier1_annual_active_at_cutover, legacy_was_board_at_cutover,
      import_source, imported_at,
      version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT(legacy_member_id) DO UPDATE SET
      legacy_user_id = excluded.legacy_user_id,
      legacy_email = excluded.legacy_email,
      legacy_email2 = excluded.legacy_email2,
      legacy_email3 = excluded.legacy_email3,
      real_name = excluded.real_name,
      display_name = excluded.display_name,
      display_name_normalized = excluded.display_name_normalized,
      city = excluded.city,
      region = excluded.region,
      country = excluded.country,
      bio = excluded.bio,
      birth_date = excluded.birth_date,
      street_address = excluded.street_address,
      postal_code = excluded.postal_code,
      ifpa_join_date = excluded.ifpa_join_date,
      first_competition_year = excluded.first_competition_year,
      is_hof = excluded.is_hof,
      is_bap = excluded.is_bap,
      legacy_is_admin = excluded.legacy_is_admin,
      legacy_ever_paid_tier2 = excluded.legacy_ever_paid_tier2,
      legacy_ever_paid_tier1_lifetime = excluded.legacy_ever_paid_tier1_lifetime,
      legacy_tier1_annual_active_at_cutover = excluded.legacy_tier1_annual_active_at_cutover,
      legacy_was_board_at_cutover = excluded.legacy_was_board_at_cutover,
      import_source = excluded.import_source,
      imported_at = excluded.imported_at
  `).run(
    legacyId,
    o.legacy_user_id ?? null,
    // Legacy emails are stored lowercase, mirroring the real loader: the claim
    // lookup seeks the plain (binary) email indexes with a lowercased lookup
    // value, so a mixed-case stored address would never match.
    o.legacy_email ? o.legacy_email.toLowerCase() : null,
    o.legacy_email2 ? o.legacy_email2.toLowerCase() : null,
    o.legacy_email3 ? o.legacy_email3.toLowerCase() : null,
    name,
    display,
    display.toLowerCase(),
    o.city ?? null,
    o.region ?? null,
    o.country ?? null,
    o.bio ?? null,
    o.birth_date ?? null,
    o.street_address ?? null,
    o.postal_code ?? null,
    o.ifpa_join_date ?? null,
    o.first_competition_year ?? null,
    o.is_hof ?? 0,
    o.is_bap ?? 0,
    o.legacy_is_admin ?? 0,
    o.legacy_ever_paid_tier2 ?? 0,
    o.legacy_ever_paid_tier1_lifetime ?? 0,
    o.legacy_tier1_annual_active_at_cutover ?? 0,
    o.legacy_was_board_at_cutover ?? 0,
    o.import_source ?? 'test',
    nowIso(),
  );
  if (o.claimed_by_member_id && o.claimed_at) {
    db.prepare(`
      UPDATE legacy_members
      SET claimed_by_member_id = ?, claimed_at = ?, version = version + 1
      WHERE legacy_member_id = ?
    `).run(o.claimed_by_member_id, o.claimed_at, legacyId);
  }
  return legacyId;
}

// ── Historical person ─────────────────────────────────────────────────────────

export interface HistoricalPersonOverrides {
  person_id?: string;
  person_name?: string;
  legacy_member_id?: string | null;
  country?: string | null;
  first_year?: number | null;
  last_year?: number | null;
  event_count?: number;
  placement_count?: number;
  bap_member?: 0 | 1;
  bap_induction_year?: number | null;
  hof_member?: 0 | 1;
  hof_induction_year?: number | null;
  source?: string | null;
  source_scope?: string;
  aliases?: string | null;
  is_deceased?: 0 | 1;
}

export function insertHistoricalPerson(db: BetterSqlite3.Database, o: HistoricalPersonOverrides = {}): string {
  const id = o.person_id ?? `person-test-${uid()}`;
  if (o.legacy_member_id) {
    const existing = db.prepare(`SELECT 1 FROM legacy_members WHERE legacy_member_id = ?`).get(o.legacy_member_id);
    if (!existing) {
      insertLegacyMember(db, { legacy_member_id: o.legacy_member_id, real_name: o.person_name });
    }
  }
  db.prepare(`
    INSERT INTO historical_persons (
      person_id, person_name, legacy_member_id, country, first_year, last_year,
      event_count, placement_count,
      bap_member, bap_induction_year, hof_member, hof_induction_year,
      source, source_scope, aliases, is_deceased
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    o.person_name         ?? 'Test Person',
    o.legacy_member_id    ?? null,
    o.country             ?? 'United States',
    o.first_year          ?? null,
    o.last_year           ?? null,
    o.event_count         ?? 0,
    o.placement_count     ?? 0,
    o.bap_member          ?? 0,
    o.bap_induction_year  ?? null,
    o.hof_member          ?? 0,
    o.hof_induction_year  ?? null,
    o.source              ?? null,
    o.source_scope        ?? 'CANONICAL',
    o.aliases             ?? null,
    o.is_deceased         ?? 0,
  );
  return id;
}

// ── Club ───────────────────────────────────────────────────────────────────────

export interface ClubOverrides {
  id?: string;
  hashtag_tag_id?: string;
  name?: string;
  description?: string;
  city?: string;
  region?: string | null;
  country?: string;
  external_url?: string | null;
  // Public reads hide a club URL until it is verified. A provided external_url is
  // treated as verified-by-default here so fixtures that just want a visible link
  // do not each repeat a stamp; set external_url_validated_at: null to model the
  // unverified case, or external_url_quarantine_reason to model a flagged one.
  external_url_validated_at?: string | null;
  external_url_quarantine_reason?: string | null;
  status?: 'active' | 'inactive' | 'archived';
  // Gives the club an ordinary '#club_' public tag instead of the reserved
  // '#club_test_' fixture tag, so its detail page is a normal public page (the
  // persona crawl navigates these). It does NOT make the club appear in the public
  // directory: the 'club-test-' internal id is the authoritative fixture identity
  // and the directory views exclude it whatever the tag. A test that needs a club
  // to appear IN the directory must also pass a real (non 'club-test-') id.
  publiclyVisible?: boolean;
  /** The club's cover photo pointer; NULL (no cover) by default. */
  cover_media_id?: string | null;
  /** When and where the club kicks; NULL by default, as on every imported club. */
  kick_days?: string | null;
  kick_time?: string | null;
  kick_place?: string | null;
  time_zone?: string | null;
}

export function insertClub(db: BetterSqlite3.Database, o: ClubOverrides = {}): string {
  // Every factory club is unmistakably test-created on two independent columns:
  // the 'club-test-' internal id (which the persona refresh runner and the deploy
  // QC gate key on for teardown and rejection) and, by default, the reserved
  // '#club_test_' public tag the public directory excludes. A test that needs an
  // ordinary publicly visible club opts out of only the public tag; the id stays,
  // so the row is still caught if it ever reaches a shared or deployable database.
  const id    = o.id             ?? `club-test-${uid()}`;
  const tagNs = o.publiclyVisible ? 'club' : 'club_test';
  const tagId = o.hashtag_tag_id
    ?? insertTag(db, { standard_type: 'club', tag_normalized: `#${tagNs}_${uid()}` });
  const externalUrl = o.external_url !== undefined ? o.external_url : null;
  const validatedAt = o.external_url_validated_at !== undefined
    ? o.external_url_validated_at
    : (externalUrl ? nowIso() : null);
  const quarantineReason = o.external_url_quarantine_reason ?? null;
  db.prepare(`
    INSERT INTO clubs (
      id, hashtag_tag_id, name, description, city, region, country,
      external_url, external_url_validated_at, external_url_quarantine_reason, status,
      cover_media_id, kick_days, kick_time, kick_place, time_zone,
      created_at, created_by, updated_at, updated_by, version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `).run(
    id, tagId,
    o.name         ?? 'Test Club',
    o.description  ?? '',
    o.city         ?? 'Testville',
    o.region       !== undefined ? o.region : null,
    o.country      ?? 'United States',
    externalUrl,
    validatedAt,
    quarantineReason,
    o.status       ?? 'active',
    o.cover_media_id ?? null,
    o.kick_days ?? null, o.kick_time ?? null, o.kick_place ?? null, o.time_zone ?? null,
    nowIso(), SYS, nowIso(), SYS,
  );
  return id;
}

// ── Club bootstrap leader ─────────────────────────────────────────────────────

export type ClubBootstrapLeaderRole = 'leader' | 'co-leader';
export type ClubBootstrapLeaderStatus =
  'provisional' | 'claimed' | 'superseded' | 'rejected';

export interface ClubBootstrapLeaderOverrides {
  id?: string;
  club_id: string;            // required — FK to clubs(id)
  legacy_member_id: string;   // required — FK target on historical_persons.legacy_member_id
  role?: ClubBootstrapLeaderRole;
  status?: ClubBootstrapLeaderStatus;
  imported_member_id?: string | null;
  claimed_member_id?: string | null;
  confidence_score?: number | null;
  notes?: string | null;
}

/**
 * Insert a club_bootstrap_leaders row. The legacy_member_id is what the
 * production loader joins to historical_persons.legacy_member_id at render
 * time, so callers should ensure a matching historical_persons row exists
 * (use insertHistoricalPerson with legacy_member_id set).
 */
export function insertClubBootstrapLeader(
  db: BetterSqlite3.Database,
  o: ClubBootstrapLeaderOverrides,
): string {
  const id = o.id ?? `cbl-test-${uid()}`;
  db.prepare(`
    INSERT INTO club_bootstrap_leaders (
      id, created_at, created_by, updated_at, updated_by, version,
      club_id, imported_member_id, claimed_member_id, legacy_member_id,
      role, confidence_score, status, notes
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, nowIso(), SYS, nowIso(), SYS,
    o.club_id,
    o.imported_member_id ?? null,
    o.claimed_member_id  ?? null,
    o.legacy_member_id,
    o.role   ?? 'leader',
    o.confidence_score ?? 0.9,
    o.status ?? 'provisional',
    o.notes  ?? null,
  );
  return id;
}

// ── Club bootstrap leader signal ──────────────────────────────────────────────

export type ClubBootstrapLeaderSignalType =
  | 'listed_contact' | 'affiliation' | 'hosting' | 'roster' | 'mirror_text'
  | 'tier_signal' | 'recent_activity' | 'geographic_alignment';

export interface ClubBootstrapLeaderSignalOverrides {
  id?: string;
  bootstrap_leader_id: string;     // required — FK to club_bootstrap_leaders(id)
  signal_type: ClubBootstrapLeaderSignalType;
  is_present: 0 | 1;
  signal_payload_json?: string;
  source?: string;
}

/**
 * Insert a club_bootstrap_leader_signals row. Production loader 08 emits one
 * row per (leader, signal_type); tests typically seed only the signal_types
 * they need to drive a particular classification gate.
 */
export function insertClubBootstrapLeaderSignal(
  db: BetterSqlite3.Database,
  o: ClubBootstrapLeaderSignalOverrides,
): string {
  const id = o.id ?? `cbls-test-${uid()}`;
  db.prepare(`
    INSERT INTO club_bootstrap_leader_signals (
      id, created_at, created_by, updated_at, updated_by, version,
      bootstrap_leader_id, signal_type, signal_payload_json,
      is_present, source
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
  `).run(
    id, nowIso(), SYS, nowIso(), SYS,
    o.bootstrap_leader_id,
    o.signal_type,
    o.signal_payload_json ?? '{}',
    o.is_present,
    o.source ?? 'test_fixture',
  );
  return id;
}

// ── Club leader (live leadership row) ─────────────────────────────────────────
//
// The club_leaders table is what the club-content authorization gate reads: a
// confirmed live co-leader, distinct from the migration-time
// club_bootstrap_leaders claim. Co-leaders are a flat equal set (the only role
// is 'co-leader'); a member co-leads at most three clubs. Two co-leaders of
// different clubs is the adjacent-owner shape that catches club-scoped
// authorization that checks only "any leadership row".

export interface ClubLeaderOverrides {
  id?: string;
  club_id: string;   // required — FK to clubs(id)
  member_id: string; // required — FK to members(id)
  /** When they became a co-leader; now by default. An older one is no recent sign of life. */
  created_at?: string;
}

export function insertClubLeader(db: BetterSqlite3.Database, o: ClubLeaderOverrides): string {
  const id = o.id ?? `cl-test-${uid()}`;
  const at = o.created_at ?? nowIso();
  db.prepare(`
    INSERT INTO club_leaders (
      id, created_at, created_by, updated_at, updated_by, version,
      club_id, member_id, role, added_at
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
  `).run(id, at, SYS, at, SYS, o.club_id, o.member_id, 'co-leader', at);
  return id;
}

// ── Member club affiliation ───────────────────────────────────────────────────

export interface MemberClubAffiliationOverrides {
  id?: string;
  is_current?: 0 | 1;
  is_primary?: 0 | 1;
  source?: 'legacy_claim' | 'admin' | 'member_self_service';
  /** When the member joined; now by default. An older join is no recent sign of life. */
  created_at?: string;
}

export function insertMemberClubAffiliation(
  db: BetterSqlite3.Database,
  memberId: string,
  clubId: string,
  o: MemberClubAffiliationOverrides = {},
): string {
  const id = o.id ?? `mca-test-${uid()}`;
  const at = o.created_at ?? nowIso();
  db.prepare(`
    INSERT INTO member_club_affiliations (
      id, created_at, created_by, updated_at, updated_by, version,
      member_id, club_id, is_current, is_primary, source
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
  `).run(
    id, at, SYS, at, SYS,
    memberId, clubId,
    o.is_current ?? 1,
    o.is_primary ?? 0,
    o.source ?? 'member_self_service',
  );
  return id;
}

// ── Member report that a club is no longer active ─────────────────────────────

export interface ClubMemberReportOverrides {
  id?: string;
  club_id: string;   // required — FK to clubs(id)
  member_id: string; // required — FK to members(id)
  status?: 'standing' | 'withdrawn' | 'dismissed';
  /** When the report was filed; now by default. */
  reported_at?: string;
  note_text?: string | null;
}

export function insertClubMemberReport(db: BetterSqlite3.Database, o: ClubMemberReportOverrides): string {
  const id = o.id ?? `cmr-test-${uid()}`;
  const at = o.reported_at ?? nowIso();
  db.prepare(`
    INSERT INTO club_member_reports (
      id, created_at, created_by, updated_at, updated_by, version,
      club_id, member_id, status, reported_at, note_text
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
  `).run(
    id, at, o.member_id, at, o.member_id,
    o.club_id, o.member_id, o.status ?? 'standing', at, o.note_text ?? null,
  );
  return id;
}

// ── Member external link ──────────────────────────────────────────────────────
//
// Minimal `member_links` row factory. The application validates and stamps
// `validated_at` on real writes; this factory seeds an already-validated link
// for read/display tests.

export interface MemberLinkOverrides {
  id?: string;
  label?: string;
  url?: string;
  validated_at?: string | null;
  sort_order?: number;
}

export function insertMemberLink(
  db: BetterSqlite3.Database,
  memberId: string,
  o: MemberLinkOverrides = {},
): string {
  const id = o.id ?? `mlink-test-${uid()}`;
  db.prepare(`
    INSERT INTO member_links (
      id, created_at, created_by, updated_at, updated_by, version,
      member_id, label, url, validated_at, sort_order
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
  `).run(
    id, nowIso(), SYS, nowIso(), SYS,
    memberId,
    o.label ?? 'My Site',
    o.url ?? 'https://example.com/',
    o.validated_at === undefined ? nowIso() : o.validated_at,
    o.sort_order ?? 0,
  );
  return id;
}

// ── Erasure log ───────────────────────────────────────────────────────────────
//
// `erasure_log` row factory. The ledger, not the purge marker on the member row,
// is what says which erasure a record received, so a fixture standing in for an
// erased account needs its ledger row or the record still reads as standing.

export interface ErasureLogOverrides {
  id?: string;
  created_at?: string;
  created_by?: string;
  erasure_kind?: 'account_pii_purge' | 'deceased_contact_scrub';
}

export function insertErasureLog(
  db: BetterSqlite3.Database,
  memberId: string,
  o: ErasureLogOverrides = {},
): string {
  const id = o.id ?? `erasure-test-${uid()}`;
  db.prepare(`
    INSERT INTO erasure_log (id, created_at, created_by, entity_type, entity_id, erasure_kind)
    VALUES (?, ?, ?, 'member', ?, ?)
  `).run(
    id,
    o.created_at ?? nowIso(),
    o.created_by ?? SYS,
    memberId,
    o.erasure_kind ?? 'account_pii_purge',
  );
  return id;
}

// ── Payment ───────────────────────────────────────────────────────────────────
//
// `payments` row factory. Covers the FK-target use (e.g.
// member_tier_grants.related_payment_id) and the provider-identifier and
// creation-time fields that reconciliation matches on. It does not drive the
// lifecycle: a status transition is produced by exercising the webhook handlers,
// because a row set straight to a terminal status has no transition-ledger entry
// and would misrepresent how the system actually reaches that state.

export interface PaymentOverrides {
  id?: string;
  member_id?: string | null;
  payment_type?: 'donation' | 'membership' | 'event_registration';
  amount_cents?: number;
  currency?: string;
  /** What the payer was charged in a currency of their own; set with
   *  charged_currency or not at all. */
  charged_amount?: number | null;
  charged_currency?: string | null;
  status?: 'pending' | 'succeeded' | 'failed' | 'canceled' | 'refunded';
  descriptor?: string;
  purchased_tier_status?: 'tier1' | 'tier2' | null;
  created_at?: string;
  stripe_payment_intent_id?: string | null;
  stripe_checkout_session_id?: string | null;
  stripe_subscription_id?: string | null;
  stripe_invoice_id?: string | null;
  /** The provider's customer handle carried on the payment, which a retention
   *  purge has to clear. Null by default, as on a row that never had one. */
  stripe_customer_id?: string | null;
  recurring_subscription_id?: string | null;
  donation_note?: string | null;
  metadata_json?: string;
  /** Defaults to null, the "written before the mode was recorded" state, so a
   *  test that cares about the badge has to say which mode it means. */
  provider_livemode?: 0 | 1 | null;
}

export function insertPayment(db: BetterSqlite3.Database, o: PaymentOverrides = {}): string {
  const id = o.id ?? `pay-test-${uid()}`;
  const paymentType = o.payment_type ?? 'membership';
  const purchasedTier =
    paymentType === 'membership'
      ? (o.purchased_tier_status ?? 'tier1')
      : (o.purchased_tier_status ?? null);
  const createdAt = o.created_at ?? nowIso();
  db.prepare(`
    INSERT INTO payments (
      id, created_at, created_by, updated_at, updated_by, version,
      member_id,
      payment_type, amount_cents, currency, charged_amount, charged_currency,
      status, descriptor,
      purchased_tier_status,
      stripe_payment_intent_id, stripe_checkout_session_id, stripe_subscription_id,
      stripe_invoice_id, stripe_customer_id,
      recurring_subscription_id, donation_note, metadata_json,
      provider_livemode
    ) VALUES (?, ?, 'system', ?, 'system', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, createdAt, createdAt,
    o.member_id ?? null,
    paymentType,
    o.amount_cents ?? 1000,
    o.currency ?? 'USD',
    o.charged_amount ?? null,
    o.charged_currency ?? null,
    o.status ?? 'succeeded',
    o.descriptor ?? 'Test payment',
    purchasedTier,
    o.stripe_payment_intent_id ?? null,
    o.stripe_checkout_session_id ?? null,
    o.stripe_subscription_id ?? null,
    o.stripe_invoice_id ?? null,
    o.stripe_customer_id ?? null,
    o.recurring_subscription_id ?? null,
    o.donation_note ?? null,
    o.metadata_json ?? '{}',
    // Real money unless a test says otherwise. A seeded payment stands in for
    // business the organization actually did, and the money reports count only
    // what is provably real, so an unset flag would silently drop every seeded
    // payment out of the totals under test. A test about rehearsal money passes
    // 0, and one about rows predating the flag passes null. Tested for presence
    // rather than nullishness, because null is a meaningful value here and a
    // `??` default would silently turn "mode never recorded" back into real.
    'provider_livemode' in o ? o.provider_livemode ?? null : 1,
  );
  return id;
}

// ── Recurring donation subscription ───────────────────────────────────────────
//
// Local mirror of a payment-provider subscription. Seeded directly only where a
// test needs a subscription to already exist; a test of the subscription
// lifecycle itself drives the real webhook handlers instead, so the transition
// ledger and the audit trail are produced the way production produces them.

export interface RecurringDonationSubscriptionOverrides {
  id?: string;
  member_id: string;
  stripe_customer_id?: string;
  stripe_subscription_id?: string | null;
  /** The checkout session that opened the row. Only an unresolved row carries
   *  one, so it defaults to null and is set explicitly when building one. */
  checkout_session_id?: string | null;
  created_at?: string;
  status?: 'incomplete' | 'active' | 'past_due' | 'canceled';
  amount_cents?: number;
  currency?: string;
  started_at?: string;
  donation_note?: string | null;
  is_cancel_at_period_end?: 0 | 1;
  cancel_requested_at?: string | null;
  canceled_at?: string | null;
  failure_count?: number;
  /** The provider event that last moved the row; it must name a stripe_events
   *  row, so seed one with insertStripeEvent first. */
  last_stripe_event_id?: string | null;
  last_stripe_event_created?: string | null;
  /** The mode the provider confirmed the subscription in. Defaults to live,
   *  matching the payment factory; pass 0 for a rehearsal row and null for one
   *  written before the mode was recorded. */
  provider_livemode?: 0 | 1 | null;
}

export function insertRecurringDonationSubscription(
  db: BetterSqlite3.Database,
  o: RecurringDonationSubscriptionOverrides,
): string {
  const id = o.id ?? `rds-test-${uid()}`;
  const startedAt = o.started_at ?? nowIso();
  const status = o.status ?? 'active';
  db.prepare(`
    INSERT INTO recurring_donation_subscriptions (
      id, created_at, created_by, updated_at, updated_by, version,
      member_id, stripe_customer_id, stripe_subscription_id, checkout_session_id,
      status, amount_cents, currency, billing_interval,
      started_at, status_updated_at,
      is_cancel_at_period_end, cancel_requested_at, canceled_at,
      donation_note, failure_count, last_stripe_event_id, last_stripe_event_created, provider_livemode
    ) VALUES (?, ?, 'system', ?, 'system', 1, ?, ?, ?, ?, ?, ?, ?, 'yearly', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, o.created_at ?? startedAt, startedAt,
    o.member_id,
    // An unresolved checkout has neither provider identifier yet, and the
    // table's CHECK enforces that only such a row may lack them, so the
    // defaults have to follow the status the same way canceled_at does.
    o.stripe_customer_id ?? (status === 'incomplete' ? null : `cus-test-${uid()}`),
    o.stripe_subscription_id ?? (status === 'incomplete' ? null : `sub-test-${uid()}`),
    o.checkout_session_id ?? (status === 'incomplete' ? `cs-test-${uid()}` : null),
    status,
    o.amount_cents ?? 2500,
    o.currency ?? 'USD',
    startedAt, startedAt,
    o.is_cancel_at_period_end ?? 0,
    o.cancel_requested_at ?? null,
    // The table refuses a cancellation time on a live subscription, so the
    // default follows the status rather than being independently settable.
    o.canceled_at ?? (status === 'canceled' ? startedAt : null),
    o.donation_note ?? null,
    o.failure_count ?? 0,
    o.last_stripe_event_id ?? null,
    o.last_stripe_event_created ?? null,
    'provider_livemode' in o ? o.provider_livemode ?? null : 1,
  );
  return id;
}

// ── Member tier grant ─────────────────────────────────────────────────────────
//
// Append-only ledger row in member_tier_grants. UPDATE/DELETE blocked by triggers.
// `created_at` overrides are honored so tests can build deterministic ordering;
// the latest-row-per-member computation in member_tier_current uses
// (created_at DESC, id DESC).

export type MemberTierString = 'tier0' | 'tier1' | 'tier2' | 'tier3';
export type MemberTierChangeType =
  | 'grant' | 'revoke' | 'correct' | 'governance_set' | 'governance_removed';

export interface MemberTierGrantOverrides {
  id?: string;
  created_at?: string;
  member_id: string;
  actor_member_id?: string | null;
  change_type?: MemberTierChangeType;
  old_tier_status?: MemberTierString | null;
  new_tier_status?: MemberTierString;
  old_underlying_tier_status?: 'tier1' | 'tier2' | null;
  new_underlying_tier_status?: 'tier1' | 'tier2' | null;
  reason_code?: string;
  reason_text?: string | null;
  related_payment_id?: string | null;
}

export function insertMemberTierGrant(
  db: BetterSqlite3.Database,
  o: MemberTierGrantOverrides,
): string {
  const id = o.id ?? `mtg-test-${uid()}`;
  db.prepare(`
    INSERT INTO member_tier_grants (
      id, created_at, created_by,
      member_id, actor_member_id,
      change_type,
      old_tier_status, new_tier_status,
      old_underlying_tier_status, new_underlying_tier_status,
      reason_code, reason_text,
      related_payment_id
    ) VALUES (?, ?, 'system', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    o.created_at ?? nowIso(),
    o.member_id,
    o.actor_member_id ?? null,
    o.change_type ?? 'grant',
    o.old_tier_status ?? null,
    o.new_tier_status ?? 'tier1',
    o.old_underlying_tier_status ?? null,
    o.new_underlying_tier_status ?? null,
    o.reason_code ?? 'purchase.tier1',
    o.reason_text ?? null,
    o.related_payment_id ?? null,
  );
  return id;
}

// ── Active Player grant ───────────────────────────────────────────────────────
//
// Append-only ledger row in active_player_grants. UPDATE/DELETE blocked by triggers.
// At most one of related_registration_id / related_club_affiliation_id /
// related_vouch_id may be non-NULL (DB CHECK).

export type ActivePlayerChangeType = 'grant' | 'extend' | 'expire' | 'end' | 'correct';

export interface ActivePlayerGrantOverrides {
  id?: string;
  created_at?: string;
  member_id: string;
  actor_member_id?: string | null;
  change_type?: ActivePlayerChangeType;
  old_active_player_expires_at?: string | null;
  new_active_player_expires_at?: string | null;
  reason_code?: string;
  reason_text?: string | null;
  related_event_id?: string | null;
  related_registration_id?: string | null;
  related_club_id?: string | null;
  related_club_affiliation_id?: string | null;
  related_vouch_id?: string | null;
}

export function insertActivePlayerGrant(
  db: BetterSqlite3.Database,
  o: ActivePlayerGrantOverrides,
): string {
  const id = o.id ?? `apg-test-${uid()}`;
  db.prepare(`
    INSERT INTO active_player_grants (
      id, created_at, created_by,
      member_id, actor_member_id,
      change_type,
      old_active_player_expires_at, new_active_player_expires_at,
      reason_code, reason_text,
      related_event_id, related_registration_id,
      related_club_id, related_club_affiliation_id,
      related_vouch_id
    ) VALUES (?, ?, 'system', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    o.created_at ?? nowIso(),
    o.member_id,
    o.actor_member_id ?? null,
    o.change_type ?? 'grant',
    o.old_active_player_expires_at ?? null,
    o.new_active_player_expires_at ?? null,
    o.reason_code ?? 'official_event_attendance',
    o.reason_text ?? null,
    o.related_event_id ?? null,
    o.related_registration_id ?? null,
    o.related_club_id ?? null,
    o.related_club_affiliation_id ?? null,
    o.related_vouch_id ?? null,
  );
  return id;
}

// ── Tier + AP composition helpers ─────────────────────────────────────────────
//
// Ergonomic wrappers around insertMember + insertMemberTierGrant +
// insertActivePlayerGrant for callers that need a member at a known tier or
// AP state. These are pure compositions of the primitives above — no new
// schema knowledge here.

export interface CreateMemberAtTierOpts {
  id: string;
  slug: string;
  tier: 'tier0' | 'tier1' | 'tier2' | 'tier3';
  /** Required when tier === 'tier3'; the post-governance underlying tier. */
  underlying_tier_status?: 'tier1' | 'tier2';
  /** Forwarded to insertMember (admin/system flags, display name, etc.). */
  memberOverrides?: Omit<MemberOverrides, 'id' | 'slug'>;
  /** Actor on the tier grant ledger (e.g. an admin id for governance_set). */
  actor_member_id?: string | null;
}

export function createMemberAtTier(
  db: BetterSqlite3.Database,
  o: CreateMemberAtTierOpts,
): string {
  insertMember(db, { id: o.id, slug: o.slug, ...(o.memberOverrides ?? {}) });
  if (o.tier === 'tier0') {
    return o.id;
  }
  if (o.tier === 'tier3') {
    if (!o.underlying_tier_status) {
      throw new Error('createMemberAtTier(tier3) requires underlying_tier_status');
    }
    insertMemberTierGrant(db, {
      member_id: o.id,
      actor_member_id: o.actor_member_id ?? null,
      change_type: 'governance_set',
      new_tier_status: 'tier3',
      new_underlying_tier_status: o.underlying_tier_status,
      reason_code: 'governance.tier3_set',
    });
    return o.id;
  }
  insertMemberTierGrant(db, {
    member_id: o.id,
    new_tier_status: o.tier,
    reason_code: o.tier === 'tier1' ? 'purchase.tier1' : 'purchase.tier2',
  });
  return o.id;
}

export interface CreateTier0WithActivePlayerOpts {
  id: string;
  slug: string;
  /** ISO timestamp for the AP grant's new_active_player_expires_at. */
  expiresAt: string;
  reason_code?: string;
  memberOverrides?: Omit<MemberOverrides, 'id' | 'slug'>;
}

export function createTier0WithActivePlayer(
  db: BetterSqlite3.Database,
  o: CreateTier0WithActivePlayerOpts,
): string {
  insertMember(db, { id: o.id, slug: o.slug, ...(o.memberOverrides ?? {}) });
  insertActivePlayerGrant(db, {
    member_id: o.id,
    change_type: 'grant',
    new_active_player_expires_at: o.expiresAt,
    reason_code: o.reason_code ?? 'official_event_attendance',
  });
  return o.id;
}

export interface CreateTier3WithUnderlyingOpts {
  id: string;
  slug: string;
  underlying_tier_status: 'tier1' | 'tier2';
  actor_member_id?: string | null;
  memberOverrides?: Omit<MemberOverrides, 'id' | 'slug'>;
}

export function createTier3WithUnderlying(
  db: BetterSqlite3.Database,
  o: CreateTier3WithUnderlyingOpts,
): string {
  return createMemberAtTier(db, {
    id: o.id,
    slug: o.slug,
    tier: 'tier3',
    underlying_tier_status: o.underlying_tier_status,
    actor_member_id: o.actor_member_id ?? null,
    memberOverrides: o.memberOverrides,
  });
}

// ── Onboarding tasks ──────────────────────────────────────────────────────────

export type OnboardingTaskType = 'personal_details' | 'legacy_claim' | 'club_affiliations';
export type OnboardingTaskState =
  'pending' | 'completed';

/**
 * Insert one member_onboarding_tasks row at an explicit state. completed_at is
 * stamped only for the terminal 'completed' state (the wizard stamps it on
 * completion); every other state leaves completed_at NULL. INSERT OR IGNORE
 * keeps the UNIQUE(member_id, task_type) contract: the first state set for a
 * task wins, so callers seed a task once.
 *
 * The seed is read back and asserted to have landed in the requested state.
 * INSERT OR IGNORE silently drops the row on any primary-key or
 * UNIQUE(member_id, task_type) conflict, so a lost seed is otherwise invisible
 * here and surfaces far away as a wizard-gate redirect. A row that is absent, or
 * present in a state other than the one seeded, means a colliding writer (a
 * duplicate id, or the live dev server's own task-row insert when it shares this
 * database) won the row: fail loudly at the seed rather than in a distant assertion.
 */
export interface OnboardingTaskOverrides {
  /** legacy_claim row only: date-of-birth changes already made while onboarding. */
  birth_date_changes?: number | null;
  /** legacy_claim row only: when the cannot-find answer opened the last attempt. */
  last_attempt_opened_at?: string | null;
}

export function insertOnboardingTask(
  db: BetterSqlite3.Database,
  memberId: string,
  taskType: OnboardingTaskType,
  state: OnboardingTaskState = 'completed',
  o: OnboardingTaskOverrides = {},
): void {
  db.prepare(`
    INSERT OR IGNORE INTO member_onboarding_tasks
      (id, created_at, created_by, updated_at, updated_by, version, member_id, task_type, state, completed_at,
       birth_date_changes, last_attempt_opened_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
  `).run(
    `mot_${uid()}`, nowIso(), SYS, nowIso(), SYS, memberId, taskType, state, state === 'completed' ? nowIso() : null,
    o.birth_date_changes ?? null, o.last_attempt_opened_at ?? null,
  );

  const landed = db.prepare(
    'SELECT state FROM member_onboarding_tasks WHERE member_id = ? AND task_type = ?',
  ).get(memberId, taskType) as { state: string } | undefined;
  if (landed?.state !== state) {
    throw new Error(
      `Onboarding-task seed did not land: ${taskType} for ${memberId} expected state ` +
        `'${state}' but found '${landed?.state ?? 'no row'}'. A duplicate id or a ` +
        `concurrent writer won the row.`,
    );
  }
}

// The answers a prospective member's step holds until onboarding completes,
// written onto that step's existing task row in the shape the onboarding
// service stores: { claim } on legacy_claim, { answers } on club_affiliations.
export function setOnboardingHeldAnswer(
  db: BetterSqlite3.Database,
  memberId: string,
  taskType: OnboardingTaskType,
  value: unknown,
): void {
  const changed = db.prepare(`
    UPDATE member_onboarding_tasks SET answer_json = ?, updated_at = ?, version = version + 1
     WHERE member_id = ? AND task_type = ?
  `).run(JSON.stringify(value), nowIso(), memberId, taskType).changes;
  if (changed !== 1) {
    throw new Error(`Held-answer seed did not land: no ${taskType} task row for ${memberId}.`);
  }
}

export function completeOnboarding(db: BetterSqlite3.Database, memberId: string): void {
  insertOnboardingTask(db, memberId, 'personal_details', 'completed');
  insertOnboardingTask(db, memberId, 'legacy_claim', 'completed');
  insertOnboardingTask(db, memberId, 'club_affiliations', 'completed');
}

// ── Audit entry ───────────────────────────────────────────────────────────────
//
// Writes one audit_entries row directly against the passed db handle. The
// persona harness runs outside the Express request context (seed runner) and
// against an explicitly-opened connection, so it inserts the row here rather
// than through appendAuditEntry (which targets the db.ts singleton connection).
// actor_type is constrained to system|member|admin by the schema CHECK; the
// dev-shortcut origin is carried by created_by + action_type.

export interface AuditEntryOverrides {
  id?: string;
  created_by?: string;
  actor_type?: 'system' | 'member' | 'admin';
  actor_member_id?: string | null;
  action_type: string;
  entity_type?: string;
  entity_id: string;
  reason_text?: string | null;
  metadata?: Record<string, unknown>;
  /** Whether the row records real business. Left unset it takes the column's
   *  default, 'unknown', the value a process that cannot read the go-live
   *  marker stamps; a reader that counts real activity needs 'live'. */
  data_origin?: 'live' | 'test' | 'unknown';
  /** When the event happened, for a reader that groups or filters by period.
   *  Defaults to the insert time, inside every window that ends now. */
  occurred_at?: string;
  // Verbatim metadata_json, bypassing JSON.stringify. The only use is seeding a
  // deliberately invalid metadata_json (the column has no JSON CHECK) to prove
  // a reader survives corrupt metadata; normal callers pass `metadata`.
  metadata_json_raw?: string;
}

// ── Admin work-queue item ────────────────────────────────────────────────────

// Most suites raise a queue item through the surface that enqueues it, which is
// the better evidence. This builder is for the cases that need an item of a
// given shape already sitting in the queue, without driving the flow that
// raises it.
export interface WorkQueueItemOverrides {
  id?: string;
  task_type?: string;
  entity_type?: string;
  entity_id: string;
  status?: string;
  reason_text?: string | null;
  detail_text?: string | null;
  /** When the item was raised, for a caller whose surface reports how long it
   *  has been waiting. Defaults to the insert time, so the item is fresh. */
  created_at?: string;
  opened_at?: string;
  /** The actor on the row. Defaults to the system actor; pass a member id for an
   *  item that member's own action raised. */
  created_by?: string;
  /** Set both together to mint an already-resolved item. */
  resolved_at?: string | null;
  resolved_by_member_id?: string | null;
  /** Set together to mint an item an administrator has already parked. */
  parked_at?: string | null;
  parked_by_member_id?: string | null;
  park_reason?: string | null;
}

export function insertWorkQueueItem(
  db: BetterSqlite3.Database,
  o: WorkQueueItemOverrides,
): string {
  const id = o.id ?? `wq-test-${uid()}`;
  const createdAt = o.created_at ?? nowIso();
  // An item a member's own action raised was not raised by the system. Callers
  // seeding one on behalf of a member pass the actor; the default covers the
  // items the platform raises for itself.
  const actor = o.created_by ?? SYS;
  db.prepare(`
    INSERT INTO work_queue_items
      (id, created_at, created_by, updated_at, updated_by, version,
       task_type, entity_type, entity_id, status,
       opened_at, reason_text, detail_text, resolved_at, resolved_by_member_id,
       parked_at, parked_by_member_id, park_reason)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, createdAt, actor, createdAt, actor,
    o.task_type ?? 'member_link_help_request',
    o.entity_type ?? 'member',
    o.entity_id,
    o.status ?? 'open',
    o.opened_at ?? createdAt,
    o.reason_text ?? null,
    o.detail_text ?? null,
    o.resolved_at ?? null,
    o.resolved_by_member_id ?? null,
    o.parked_at ?? null,
    o.parked_by_member_id ?? null,
    o.park_reason ?? null,
  );
  return id;
}

/** One work-queue area's accountable owner, as the Area Owners form records it. */
export function insertWorkQueueTopicOwner(
  db: BetterSqlite3.Database,
  o: { topic: string; owner_member_id: string | null; id?: string; actor?: string },
): string {
  const id = o.id ?? `wqto-test-${uid()}`;
  const now = nowIso();
  const actor = o.actor ?? o.owner_member_id ?? SYS;
  db.prepare(`
    INSERT INTO work_queue_topic_owners
      (id, created_at, created_by, updated_at, updated_by, version, topic, owner_member_id)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)
  `).run(id, now, actor, now, actor, o.topic, o.owner_member_id);
  return id;
}

// ── Administrator's question to one member ───────────────────────────────────

export interface MemberMessageOverrides {
  id?: string;
  recipient_member_id: string;
  /** Defaults to any seeded administrator, since a question always has one. */
  sender_admin_member_id?: string;
  work_queue_item_id: string;
  subject?: string | null;
  body_text?: string | null;
  expected_answer_kind?: string;
  /**
   * The member's answer, when the row should already be answered. Omit for a
   * question still waiting.
   *
   * The table holds an answered row and an unanswered one to different shapes,
   * enforced by a CHECK: an answered row carries both an outcome and a
   * timestamp, an unanswered row carries neither. Passing an outcome here is
   * what moves the row to the answered shape.
   */
  answer?: {
    outcome: 'acknowledged' | 'confirmed' | 'corrected';
    note_text?: string | null;
  };
}

export interface MemberAnnouncementOverrides {
  id?: string;
  member_id: string;
  submit_token?: string;
  subject?: string;
  body_text?: string;
  status?: 'pending' | 'approved' | 'returned';
  admin_comment?: string | null;
  decided_by_member_id?: string | null;
  decided_at?: string | null;
  email_archive_id?: string | null;
  summary_event_id?: string | null;
  publish_to?: 'list' | 'feed' | 'both' | 'blog' | 'list_blog';
  news_item_id?: string | null;
  created_at?: string;
}

/**
 * A member's held community announcement. The write path stores the subject
 * and body trimmed, as typed; a decided row carries its decider and time.
 */
export function insertMemberAnnouncement(
  db: BetterSqlite3.Database,
  o: MemberAnnouncementOverrides,
): string {
  const id = o.id ?? `mann-test-${uid()}`;
  const created = o.created_at ?? nowIso();
  const status = o.status ?? 'pending';
  const decided = status !== 'pending';
  db.prepare(`
    INSERT INTO member_announcements (
      id, created_at, created_by, updated_at, updated_by, version,
      member_id, submit_token, subject, body_text, status, admin_comment,
      decided_by_member_id, decided_at, email_archive_id, summary_event_id,
      publish_to, news_item_id
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, created, o.member_id, created, o.member_id,
    o.member_id,
    o.submit_token ?? `tok-${uid()}`,
    (o.subject ?? 'Club meetup on Saturday').trim(),
    (o.body_text ?? 'Come and kick with us in the park at noon.').trim(),
    status,
    o.admin_comment ?? null,
    o.decided_by_member_id ?? null,
    o.decided_at ?? (decided ? nowIso() : null),
    o.email_archive_id ?? null,
    o.summary_event_id ?? null,
    o.publish_to ?? 'list',
    o.news_item_id ?? null,
  );
  return id;
}

/**
 * One news feed item. The default is an administrator-style News item with no
 * source entity; an automatic item passes its type and entity, and records
 * that entity as the one it was created for unless told otherwise; and a
 * Community post passes `community_post` and its author. The body is stored
 * as the Markdown the author wrote, so any Markdown may be passed here.
 */
export interface NewsItemOverrides {
  id?: string;
  published_at?: string;
  news_type?: string;
  title?: string;
  body?: string;
  entity_type?: string | null;
  entity_id?: string | null;
  /** The entity an automatic item was created for, where it links elsewhere since. */
  source_entity_id?: string | null;
  is_public?: 0 | 1;
  author_member_id?: string | null;
  created_by?: string;
  address_slug?: string;
}

export function insertNewsItem(db: BetterSqlite3.Database, o: NewsItemOverrides = {}): string {
  const id = o.id ?? `news-test-${uid()}`;
  const createdBy = o.created_by ?? 'test';
  const publishedAt = o.published_at ?? nowIso();
  const newsType = o.news_type ?? 'announcement';
  const title = o.title ?? 'Footbag news worth sharing';
  // The address the real flow gives the item.
  const eventTag = o.entity_type === 'event'
    ? db.prepare('SELECT t.tag_normalized AS tag FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?')
      .get(o.entity_id) as { tag: string } | undefined
    : undefined;
  const taken = newsType === 'blog_post'
    ? db.prepare("SELECT 1 FROM news_items WHERE address_slug = ? AND news_type = 'blog_post' AND author_member_id IS ?")
    : db.prepare("SELECT 1 FROM news_items WHERE address_slug = ? AND news_type <> 'blog_post'");
  const authorArg = newsType === 'blog_post' ? [o.author_member_id ?? null] : [];
  const address = o.address_slug ?? newsAddress(
    publishedAt, eventTag ? eventNameOfTag(eventTag.tag) : title,
    (candidate) => taken.get(candidate, ...authorArg) !== undefined,
  );
  const isAutomatic = !['announcement', 'community_post', 'blog_post'].includes(newsType);
  db.prepare(`
    INSERT INTO news_items (
      id, created_at, created_by, updated_at, updated_by, version,
      published_at, news_type, title, body, entity_type, entity_id, source_entity_id, is_public,
      author_member_id, address_slug
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, nowIso(), createdBy, nowIso(), createdBy,
    publishedAt,
    newsType,
    title,
    o.body ?? 'A short **Markdown** body.',
    o.entity_type ?? null,
    o.entity_id ?? null,
    o.source_entity_id !== undefined ? o.source_entity_id : isAutomatic ? o.entity_id ?? null : null,
    o.is_public ?? 1,
    o.author_member_id ?? null,
    address,
  );
  return id;
}

export function insertMemberMessage(
  db: BetterSqlite3.Database,
  o: MemberMessageOverrides,
): string {
  const id = o.id ?? `mmsg-test-${uid()}`;
  // A question always comes from an administrator, and the column is a foreign
  // key, so one has to exist. Reuse a seeded administrator where the harness has
  // already made one; otherwise stand one up, because a question with no sender
  // is not a state the application can produce.
  const sender = o.sender_admin_member_id
    ?? (db.prepare('SELECT id FROM members WHERE is_admin = 1 LIMIT 1').get() as
        { id: string } | undefined)?.id
    ?? insertMember(db, {
      slug: `persona_asking_admin_${uid()}`,
      real_name: 'Persona Asking Admin',
      is_admin: 1,
    });
  db.prepare(`
    INSERT INTO member_messages
      (id, created_at, created_by, updated_at, updated_by, version,
       recipient_member_id, sender_admin_member_id, work_queue_item_id,
       subject, body_text, expected_answer_kind, status, sent_at,
       outcome, note_text, answered_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, nowIso(), sender, nowIso(), sender,
    o.recipient_member_id, sender, o.work_queue_item_id,
    o.subject ?? null, o.body_text ?? null,
    o.expected_answer_kind ?? 'confirm_birth_date',
    o.answer ? 'answered' : 'sent',
    nowIso(),
    o.answer?.outcome ?? null,
    o.answer?.note_text ?? null,
    o.answer ? nowIso() : null,
  );
  return id;
}

export function insertAuditEntry(db: BetterSqlite3.Database, o: AuditEntryOverrides): string {
  const id = o.id ?? `audit-test-${uid()}`;
  const metadataJson = o.metadata_json_raw ?? JSON.stringify(o.metadata ?? {});
  // Stamped now, as the write path stamps a row, so a seeded row sits where a
  // real one would: inside the recent windows the audit readers default to.
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO audit_entries (
      id, created_at, created_by,
      occurred_at, actor_type, actor_member_id,
      action_type, entity_type, entity_id,
      category, reason_text, metadata_json, data_origin
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, now, o.created_by ?? SYS,
    o.occurred_at ?? now, o.actor_type ?? 'system', o.actor_member_id ?? null,
    o.action_type, o.entity_type ?? 'member', o.entity_id,
    auditTopicFor(o.action_type), o.reason_text ?? null,
    metadataJson, o.data_origin ?? 'unknown',
  );
  return id;
}

// ── Mailing list subscription ─────────────────────────────────────────────────
//
// Ensures the parent mailing_lists row exists (PK = slug, name is UNIQUE), then
// inserts one mailing_list_subscriptions row. `status` drives the
// subscribed/unsubscribed dimension the member mailing-list surfaces read.
// Defaulting the list name to the slug keeps the UNIQUE(name) constraint aligned
// with the slug, so two distinct slugs never collide on name.

export type MailingListSubscriptionStatus =
  'subscribed' | 'unsubscribed' | 'bounced' | 'complained' | 'suppressed';

export interface MailingListSubscriptionOverrides {
  id?: string;
  list_slug?: string;
  list_name?: string;
  member_id: string;
  status?: MailingListSubscriptionStatus;
}

export function insertMailingListSubscription(
  db: BetterSqlite3.Database,
  o: MailingListSubscriptionOverrides,
): string {
  const slug = o.list_slug ?? 'announce';
  db.prepare(`
    INSERT OR IGNORE INTO mailing_lists (slug, updated_at, name, description)
    VALUES (?, ?, ?, '')
  `).run(slug, nowIso(), o.list_name ?? slug);
  const id = o.id ?? `mls-test-${uid()}`;
  db.prepare(`
    INSERT INTO mailing_list_subscriptions (
      id, created_at, created_by, updated_at, updated_by, version,
      mailing_list_id, member_id, status, status_updated_at
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
  `).run(id, nowIso(), SYS, nowIso(), SYS, slug, o.member_id, o.status ?? 'subscribed', nowIso());
  return id;
}

// ── Legacy club candidate ─────────────────────────────────────────────────────

export type LegacyClubCandidateClassification =
  'pre_populate' | 'onboarding_visible' | 'dormant' | 'junk';

export interface LegacyClubCandidateOverrides {
  id?: string;
  legacy_club_key?: string;
  display_name?: string;
  city?: string | null;
  region?: string | null;
  country?: string | null;
  description?: string | null;
  external_url?: string | null;
  mapped_club_id?: string | null;
  classification?: LegacyClubCandidateClassification;
  lifecycle_state?: 'archived' | 'junk_confirmed' | null;
  admin_promoted_at?: string | null;
  confidence_score?: number | null;
  bootstrap_eligible?: 0 | 1;
  // Classifier provenance on legacy_club_candidates: the substitute-contact
  // marker and the raw rule inputs. The club-cleanup logic reads the derived
  // classification; these columns are audit provenance only.
  contact_signal_substitute_applied?: 0 | 1;
  last_hosted_year?: number | null;
  max_affiliated_member_last_year?: number | null;
  contact_member_last_year?: number | null;
  created_year?: number | null;
  last_updated_year?: number | null;
  unique_member_names?: number | null;
  linkable_member_count?: number | null;
  ever_hosted?: 0 | 1;
}

export function insertLegacyClubCandidate(db: BetterSqlite3.Database, o: LegacyClubCandidateOverrides = {}): string {
  const id = o.id ?? `lcc-test-${uid()}`;
  db.prepare(`
    INSERT INTO legacy_club_candidates (
      id, legacy_club_key, display_name, city, region, country,
      description, external_url, mapped_club_id, classification,
      lifecycle_state, admin_promoted_at,
      confidence_score, bootstrap_eligible,
      contact_signal_substitute_applied,
      last_hosted_year, max_affiliated_member_last_year, contact_member_last_year,
      created_year, last_updated_year, unique_member_names, linkable_member_count,
      ever_hosted,
      created_at, created_by, updated_at, updated_by, version
    ) VALUES (
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?,
      ?, ?,
      ?,
      ?, ?, ?,
      ?, ?, ?, ?,
      ?,
      ?, ?, ?, ?, 1
    )
  `).run(
    id,
    o.legacy_club_key ?? `legacy_club_${uid()}`,
    o.display_name    ?? 'Test Club',
    o.city            !== undefined ? o.city : null,
    o.region          !== undefined ? o.region : null,
    o.country         !== undefined ? o.country : null,
    o.description     !== undefined ? o.description : null,
    o.external_url    !== undefined ? o.external_url : null,
    o.mapped_club_id  !== undefined ? o.mapped_club_id : null,
    o.classification  ?? 'junk',
    o.lifecycle_state !== undefined ? o.lifecycle_state : null,
    o.admin_promoted_at !== undefined ? o.admin_promoted_at : null,
    o.confidence_score !== undefined ? o.confidence_score : null,
    o.bootstrap_eligible ?? 0,
    o.contact_signal_substitute_applied ?? 0,
    o.last_hosted_year !== undefined ? o.last_hosted_year : null,
    o.max_affiliated_member_last_year !== undefined ? o.max_affiliated_member_last_year : null,
    o.contact_member_last_year !== undefined ? o.contact_member_last_year : null,
    o.created_year !== undefined ? o.created_year : null,
    o.last_updated_year !== undefined ? o.last_updated_year : null,
    o.unique_member_names !== undefined ? o.unique_member_names : null,
    o.linkable_member_count !== undefined ? o.linkable_member_count : null,
    o.ever_hosted ?? 0,
    nowIso(), SYS, nowIso(), SYS,
  );
  return id;
}

// ── Legacy person–club affiliation ────────────────────────────────────────────

export interface LegacyPersonClubAffiliationOverrides {
  id?: string;
  historical_person_id?: string;
  legacy_member_id?: string;
  legacy_club_candidate_id: string;
  resolution_status?: string;
  resolved_club_id?: string;
  inferred_role?: string;
  confidence_score?: number;
  display_name?: string;
}

// Wizard contract: rows arrive 'pending' from loaders;
// the onboarding wizard transitions to 'confirmed_current' AND stamps
// resolved_club_id in the same transaction. Schema CHECK enforces the pairing,
// so a caller that passes resolution_status='confirmed_current' must also
// pass resolved_club_id. Schema also CHECKs that historical_person_id OR
// legacy_member_id is non-null; provide at least one or the insert will fail.
export function insertLegacyPersonClubAffiliation(
  db: BetterSqlite3.Database,
  o: LegacyPersonClubAffiliationOverrides,
): string {
  const id = o.id ?? `lpca-test-${uid()}`;
  if (o.legacy_member_id) {
    const existing = db.prepare(`SELECT 1 FROM legacy_members WHERE legacy_member_id = ?`).get(o.legacy_member_id);
    if (!existing) {
      insertLegacyMember(db, { legacy_member_id: o.legacy_member_id });
    }
  }
  db.prepare(`
    INSERT INTO legacy_person_club_affiliations (
      id, historical_person_id, legacy_member_id, legacy_club_candidate_id,
      inferred_role, confidence_score, resolution_status, resolved_club_id, display_name,
      created_at, created_by, updated_at, updated_by, version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `).run(
    id,
    o.historical_person_id        ?? null,
    o.legacy_member_id             ?? null,
    o.legacy_club_candidate_id,
    o.inferred_role                ?? 'member',
    o.confidence_score             !== undefined ? o.confidence_score : null,
    o.resolution_status            ?? 'pending',
    o.resolved_club_id             ?? null,
    o.display_name                 ?? null,
    nowIso(), SYS, nowIso(), SYS,
  );
  return id;
}

// ── Name variant ──────────────────────────────────────────────────────────────

export interface NameVariantOverrides {
  canonical_normalized: string;
  variant_normalized: string;
  source?: 'mirror_mined' | 'admin_added' | 'member_submitted';
  created_at?: string;
}

export function insertNameVariant(
  db: BetterSqlite3.Database,
  o: NameVariantOverrides,
): void {
  db.prepare(`
    INSERT INTO name_variants (canonical_normalized, variant_normalized, source, created_at)
    VALUES (?, ?, ?, ?)
  `).run(
    o.canonical_normalized,
    o.variant_normalized,
    o.source     ?? 'mirror_mined',
    o.created_at ?? nowIso(),
  );
}

// ── Given-name variants (generic first-name shortenings) ─────────────────────

export interface GivenNameVariantOverrides {
  short_form_normalized: string;
  long_form_normalized: string;
  created_at?: string;
}

export function insertGivenNameVariant(
  db: BetterSqlite3.Database,
  o: GivenNameVariantOverrides,
): void {
  db.prepare(`
    INSERT INTO given_name_variants (short_form_normalized, long_form_normalized, created_at)
    VALUES (?, ?, ?)
  `).run(
    o.short_form_normalized,
    o.long_form_normalized,
    o.created_at ?? nowIso(),
  );
}

// ── Payment status transition ─────────────────────────────────────────────────

// Append-only row in the payment's status ledger. UPDATE and DELETE are blocked
// by triggers, so a fixture seeds the state it wants rather than editing one.
export interface PaymentStatusTransitionOverrides {
  id?: string;
  payment_id: string;
  event_type?: string;
  from_status?: 'pending' | 'succeeded' | 'failed' | 'canceled' | 'refunded' | null;
  to_status?: 'pending' | 'succeeded' | 'failed' | 'canceled' | 'refunded';
  transition_at?: string;
  created_at?: string;
  stripe_event_id?: string | null;
  stripe_payment_intent_id?: string | null;
  transition_reason_text?: string | null;
  correlation_key?: string | null;
}

export function insertPaymentStatusTransition(
  db: BetterSqlite3.Database,
  o: PaymentStatusTransitionOverrides,
): string {
  const id = o.id ?? `pst-test-${uid()}`;
  const at = o.created_at ?? nowIso();
  db.prepare(`
    INSERT INTO payment_status_transitions (
      id, created_at, created_by,
      payment_id, stripe_event_id, stripe_payment_intent_id,
      event_type, from_status, to_status, transition_at,
      transition_reason_text, correlation_key
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, at, SYS,
    o.payment_id,
    o.stripe_event_id ?? null,
    o.stripe_payment_intent_id ?? null,
    o.event_type ?? 'payment_intent.succeeded',
    o.from_status === undefined ? null : o.from_status,
    o.to_status ?? 'succeeded',
    o.transition_at ?? at,
    o.transition_reason_text ?? null,
    o.correlation_key ?? null,
  );
  return id;
}

// ── Active Player expiry-reminder ledger ──────────────────────────────────────

// Dedup marker the expiry worker writes once per reminder it enqueues. Unique on
// (member_id, expires_at, offset_label), and append-only: UPDATE and DELETE are
// blocked by triggers.
export interface ActivePlayerReminderSentOverrides {
  id?: string;
  member_id: string;
  expires_at?: string;
  offset_label?: 'days_1' | 'days_2' | 'day_of';
  sent_at?: string;
  created_at?: string;
}

export function insertActivePlayerReminderSent(
  db: BetterSqlite3.Database,
  o: ActivePlayerReminderSentOverrides,
): string {
  const id = o.id ?? `aprs-test-${uid()}`;
  const at = o.created_at ?? nowIso();
  db.prepare(`
    INSERT INTO active_player_reminder_sent (
      id, created_at, created_by, member_id, expires_at, offset_label, sent_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, at, SYS,
    o.member_id,
    o.expires_at ?? at,
    o.offset_label ?? 'days_1',
    o.sent_at ?? at,
  );
  return id;
}

// ── Cleanup-queue resolution / claim ──────────────────────────────────────────

// An admin's park-or-dismiss ruling on one cleanup-queue predicate about a
// candidate. Unique on (candidate_id, predicate_name). A parked ruling records
// who parked it; a dismissal need not.
export interface CandidateCleanupResolutionOverrides {
  id?: string;
  candidate_id: string;
  predicate_name?: string;
  resolution?: 'parked' | 'dismissed';
  parked_by_member_id?: string | null;
  reason_text?: string | null;
  created_at?: string;
}

export function insertCandidateCleanupResolution(
  db: BetterSqlite3.Database,
  o: CandidateCleanupResolutionOverrides,
): string {
  const id = o.id ?? `cdr-test-${uid()}`;
  db.prepare(`
    INSERT INTO candidate_cleanup_resolutions (
      id, created_at, created_by,
      candidate_id, predicate_name, resolution, parked_by_member_id, reason_text
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, o.created_at ?? nowIso(), SYS,
    o.candidate_id,
    o.predicate_name ?? 'promotable_candidate',
    o.resolution ?? 'parked',
    o.parked_by_member_id === undefined ? null : o.parked_by_member_id,
    o.reason_text === undefined ? null : o.reason_text,
  );
  return id;
}

// The "claimed by Admin X" hint another admin sees on a cleanup-queue item. One
// claim per item; it coordinates rather than locks.
export interface ClubCleanupClaimOverrides {
  id?: string;
  item_type?: 'club' | 'candidate';
  item_id: string;
  claimed_by_member_id: string;
  claimed_at?: string;
  created_at?: string;
}

export function insertClubCleanupClaim(
  db: BetterSqlite3.Database,
  o: ClubCleanupClaimOverrides,
): string {
  const id = o.id ?? `ccl-test-${uid()}`;
  const at = o.created_at ?? nowIso();
  db.prepare(`
    INSERT INTO club_cleanup_claims (
      id, created_at, created_by, item_type, item_id, claimed_by_member_id, claimed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, at, SYS,
    o.item_type ?? 'club',
    o.item_id,
    o.claimed_by_member_id,
    o.claimed_at ?? at,
  );
  return id;
}

// ── Member declared anchor ────────────────────────────────────────────────────

// A former surname or an old email address the member has declared, so a claim
// matched through it can be recognised. An account purge deletes these rows.
export interface MemberDeclaredAnchorOverrides {
  id?: string;
  member_id: string;
  anchor_type?: 'former_surname' | 'old_email';
  anchor_value?: string;
  created_at?: string;
  created_by?: string;
}

export function insertMemberDeclaredAnchor(
  db: BetterSqlite3.Database,
  o: MemberDeclaredAnchorOverrides,
): string {
  const id = o.id ?? `anch-test-${uid()}`;
  const at = o.created_at ?? nowIso();
  const by = o.created_by ?? SYS;
  db.prepare(`
    INSERT INTO member_declared_anchors (
      id, created_at, created_by, updated_at, updated_by, version,
      member_id, anchor_type, anchor_value
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
  `).run(
    id, at, by, at, by,
    o.member_id,
    o.anchor_type  ?? 'former_surname',
    o.anchor_value ?? 'maidenname',
  );
  return id;
}

// ── Stripe event (webhook idempotency claim) ─────────────────────────────────

// The row the webhook writes once it has processed a delivery. The payments
// health view reads the newest processed_at to tell whether deliveries are
// still arriving, so a caller that cares about silence passes its own stamps.
export interface StripeEventOverrides {
  event_id?: string;
  event_type?: string;
  created_at?: string;
  stripe_created?: string;
  processed_at?: string;
}

export function insertStripeEvent(
  db: BetterSqlite3.Database,
  o: StripeEventOverrides = {},
): string {
  const eventId = o.event_id ?? `evt_${uid()}`;
  const at = o.created_at ?? nowIso();
  db.prepare(`
    INSERT INTO stripe_events (event_id, created_at, event_type, stripe_created, processed_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    eventId,
    at,
    o.event_type     ?? 'payment_intent.succeeded',
    o.stripe_created ?? at,
    o.processed_at   ?? at,
  );
  return eventId;
}

// ── Stripe webhook failure counter ───────────────────────────────────────────

// Rejected deliveries are counted per five-minute bucket per reason rather than
// recorded one row per delivery, so recording a failure increments the bucket
// in place exactly as the webhook endpoint does. Returns the bucket key.
export interface StripeWebhookFailureOverrides {
  bucket_start?: string;
  reason?: 'signature' | 'recoverable' | 'error';
  first_seen_at?: string;
  last_seen_at?: string;
  last_event_type?: string | null;
  last_event_id?: string | null;
  expires_at?: string;
}

export function insertStripeWebhookFailure(
  db: BetterSqlite3.Database,
  o: StripeWebhookFailureOverrides = {},
): string {
  // The current five-minute bucket, kept for the reconciliation expiry
  // default of 90 days, as the webhook endpoint records a rejection.
  const nowMs = Date.now();
  const bucketMs = 5 * 60_000;
  const bucketStart = o.bucket_start ?? new Date(Math.floor(nowMs / bucketMs) * bucketMs).toISOString();
  const seenAt = o.first_seen_at ?? new Date(nowMs).toISOString();
  db.prepare(`
    INSERT INTO stripe_webhook_failures
      (bucket_start, reason, failure_count, first_seen_at, last_seen_at,
       last_event_type, last_event_id, expires_at)
    VALUES (?, ?, 1, ?, ?, ?, ?, ?)
    ON CONFLICT(bucket_start, reason) DO UPDATE SET failure_count = failure_count + 1
  `).run(
    bucketStart,
    o.reason ?? 'signature',
    seenAt,
    o.last_seen_at ?? seenAt,
    o.last_event_type ?? null,
    o.last_event_id ?? null,
    o.expires_at ?? new Date(nowMs + 90 * 86_400_000).toISOString(),
  );
  return bucketStart;
}

// ── Club cleanup resolution ──────────────────────────────────────────────────

// An administrator's verdict on one club-cleanup queue item: dismissed,
// parked, demoted or archived. A parked row carries who parked it, which is
// what the parked listing annotates.
export interface ClubCleanupResolutionOverrides {
  id?: string;
  club_id: string;
  predicate_name?: string;
  resolution?: 'dismissed' | 'parked' | 'demoted' | 'archived';
  parked_by_member_id?: string | null;
  reason_text?: string | null;
  created_at?: string;
  created_by?: string;
}

export function insertClubCleanupResolution(
  db: BetterSqlite3.Database,
  o: ClubCleanupResolutionOverrides,
): string {
  const id = o.id ?? `ccr-test-${uid()}`;
  db.prepare(`
    INSERT INTO club_cleanup_resolutions (
      id, created_at, created_by, club_id, predicate_name, resolution,
      parked_by_member_id, reason_text
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    o.created_at ?? nowIso(),
    o.created_by ?? SYS,
    o.club_id,
    o.predicate_name ?? 'crowdsource_viability',
    o.resolution ?? 'parked',
    o.parked_by_member_id ?? null,
    o.reason_text ?? null,
  );
  return id;
}

const DAY_MS = 86_400_000;

/** A calendar date the given number of days from now (negative is past). */
function dateDaysFromNow(days: number): string {
  return new Date(Date.now() + days * DAY_MS).toISOString().slice(0, 10);
}

// ── Event ─────────────────────────────────────────────────────────────────────

export interface EventOverrides {
  id?: string;
  hashtag_tag_id?: string;
  title?: string;
  description?: string;
  /** Two months ahead by default, so the default open-registration event is
   *  upcoming. A test about a past or calendar-specific event passes its dates. */
  start_date?: string;
  end_date?: string;
  city?: string;
  region?: string | null;
  country?: string;
  status?: 'draft' | 'pending_approval' | 'reg_open' | 'closed' | 'completed' | 'canceled';
  registration_status?: string;
  registration_deadline?: string | null;
  reg_opened_at?: string | null;
  sanction_status?: string;
  /** Who decided the sanction, when, and why. An event the IFPA Board awarded
   *  is sanctioned by that award, so it carries a decision and no request. */
  sanction_decided_at?: string | null;
  sanction_decided_by_member_id?: string | null;
  sanction_decision_reason?: string | null;
  /** The organizer who requested the sanction, and the member who canceled the event. */
  sanction_requested_by_member_id?: string | null;
  canceled_by_member_id?: string | null;
  /** An organizer's statement that an unsanctioned event did not take place, and who made it. */
  not_held_at?: string | null;
  not_held_by_member_id?: string | null;
  /** Paid registration is off by default; a paid event sets the flag, its
   *  currency and the fees an entrant is charged. */
  payment_enabled?: 0 | 1;
  currency?: string;
  competitor_fee_cents?: number | null;
  attendee_fee_cents?: number | null;
  /** The event's total prize money and its currency, set together or not at all. */
  prize_money_total_cents?: number | null;
  prize_money_currency?: string | null;
  is_attendee_registration_open?: 0 | 1;
  is_tshirt_size_collected?: 0 | 1;
  /** The club that hosted it, which is what gives a club its event history. */
  host_club_id?: string | null;
  /** The old club record that hosted it, while that record is not a listed club. */
  host_legacy_club_candidate_id?: string | null;
  /** The event's cover photo pointer; NULL (no cover) by default. */
  cover_media_id?: string | null;
  /** Local start and end times and their zone; NULL by default, as on every imported event. */
  start_time?: string | null;
  end_time?: string | null;
  time_zone?: string | null;
  /** Who wrote the row; the load of the old site's events signs its own `seed_loader`. */
  created_by?: string;
}

export function insertEvent(db: BetterSqlite3.Database, o: EventOverrides = {}): string {
  const id        = o.id         ?? `event-test-${uid()}`;
  const startDate = o.start_date ?? dateDaysFromNow(60);
  // A public event is addressed by event_<year>_<slug>, the year being its
  // start year, so a default event is reachable at the key its listings link.
  const tagId = o.hashtag_tag_id
    ?? insertTag(db, { tag_normalized: `#event_${startDate.slice(0, 4)}_test_${uid()}` });
  db.prepare(`
    INSERT INTO events (
      id, hashtag_tag_id, title, description, start_date, end_date,
      city, region, country, status, registration_status,
      registration_deadline, reg_opened_at, sanction_status,
      sanction_decided_at, sanction_decided_by_member_id, sanction_decision_reason,
      sanction_requested_by_member_id, canceled_by_member_id,
      not_held_at, not_held_by_member_id,
      host_club_id, host_legacy_club_candidate_id,
      payment_enabled, currency, competitor_fee_cents, attendee_fee_cents,
      prize_money_total_cents, prize_money_currency,
      is_attendee_registration_open, is_tshirt_size_collected, cover_media_id,
      start_time, end_time, time_zone,
      created_at, created_by, updated_at, updated_by, version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `).run(
    id, tagId,
    o.title              ?? 'Test Event',
    o.description        ?? 'A test event.',
    startDate,
    o.end_date           ?? dateDaysFromNow(62),
    o.city               ?? 'Testville',
    o.region             ?? null,
    o.country            ?? 'United States',
    o.status             ?? 'reg_open',
    o.registration_status ?? 'open',
    o.registration_deadline ?? null,
    o.reg_opened_at      ?? null,
    o.sanction_status    ?? 'none',
    o.sanction_decided_at ?? null,
    o.sanction_decided_by_member_id ?? null,
    o.sanction_decision_reason ?? null,
    o.sanction_requested_by_member_id ?? null,
    o.canceled_by_member_id ?? null,
    o.not_held_at ?? null,
    o.not_held_by_member_id ?? null,
    o.host_club_id       !== undefined ? o.host_club_id : null,
    o.host_legacy_club_candidate_id ?? null,
    o.payment_enabled    ?? 0,
    o.currency           ?? 'USD',
    o.competitor_fee_cents ?? null,
    o.attendee_fee_cents ?? null,
    o.prize_money_total_cents ?? null,
    o.prize_money_currency ?? null,
    o.is_attendee_registration_open ?? 0,
    o.is_tshirt_size_collected ?? 0,
    o.cover_media_id     ?? null,
    o.start_time ?? null, o.end_time ?? null, o.time_zone ?? null,
    nowIso(), o.created_by ?? SYS, nowIso(), SYS,
  );
  return id;
}

// ── event_disciplines row ─────────────────────────────────────────────────────

export interface DisciplineOverrides {
  id?: string;
  name?: string;
  /** null only on a cross-discipline aggregate standing. */
  discipline_category?: string | null;
  team_type?: string;
  /** The structured parts default to NULL, as the historical load leaves them. */
  game_id?: string | null;
  custom_game_name?: string | null;
  gender_eligibility?: 'open' | 'women' | 'mixed' | null;
  division_class?: 'novice' | 'intermediate' | 'open' | 'masters' | null;
  offers_prize_money?: 0 | 1;
  sort_order?: number;
  is_aggregate_standing?: 0 | 1;
  /** The writer; the historical load writes `seed_loader`, the only writer the
   *  schema lets carry the team entry size. Defaults to the system actor. */
  created_by?: string;
}

export function insertDiscipline(db: BetterSqlite3.Database, eventId: string, o: DisciplineOverrides = {}): string {
  const id = o.id ?? `disc-test-${uid()}`;
  db.prepare(`
    INSERT INTO event_disciplines (id, event_id, name, discipline_category, game_id, custom_game_name, team_type, gender_eligibility, division_class, offers_prize_money, sort_order, is_aggregate_standing, created_at, created_by, updated_at, updated_by, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `).run(
    id, eventId,
    o.name                ?? 'Freestyle',
    o.discipline_category === undefined ? 'freestyle' : o.discipline_category,
    o.game_id             ?? null,
    o.custom_game_name    ?? null,
    o.team_type           ?? 'singles',
    o.gender_eligibility  ?? null,
    o.division_class      ?? null,
    o.offers_prize_money  ?? 0,
    o.sort_order          ?? 1,
    o.is_aggregate_standing ?? 0,
    nowIso(), o.created_by ?? SYS, nowIso(), o.created_by ?? SYS,
  );
  return id;
}

// ── Event organizer ───────────────────────────────────────────────────────────
//
// Row in event_organizers: the member or members who run an event. Organizers
// are equals with no primary, so every row carries the one role the schema
// allows and an event can take as many as a test needs.

export interface EventOrganizerOverrides {
  id?: string;
}

export function insertEventOrganizer(
  db: BetterSqlite3.Database,
  eventId: string,
  memberId: string,
  o: EventOrganizerOverrides = {},
): string {
  const id = o.id ?? `eorg-test-${uid()}`;
  db.prepare(`
    INSERT INTO event_organizers (
      id, created_at, created_by, updated_at, updated_by, version,
      event_id, member_id, role, added_at
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
  `).run(id, nowIso(), SYS, nowIso(), SYS, eventId, memberId, 'organizer', nowIso());
  return id;
}

// ── Event registration ────────────────────────────────────────────────────────
//
// Row in the registrations table (event-attendee registration, not member
// account registration). Required as an FK target for AP grants whose
// provenance is `official_event_attendance`.

export interface RegistrationOverrides {
  id?: string;
  registration_type?: 'competitor' | 'attendee_supporter';
  status?: 'pending' | 'confirmed' | 'canceled';
  /** When the member registered. Now by default; a paid registration is
   *  stamped with its payment's time, since the two are made together. */
  registered_at?: string;
  attended_at?: string | null;
  /** The registration-fee payment this registration settles. It is how a payment
   *  reaches its event on the admin All Payments view, which joins through here
   *  rather than denormalising an event onto the payment. */
  payment_id?: string | null;
  tshirt_size?: string | null;
  /** Set together on a canceled registration, as a withdrawal or cancellation writes them. */
  cancel_reason?: string | null;
  canceled_at?: string | null;
  /** Set together on an entry fee an organizer collected at the event, which holds no payment. */
  paid_at_event_at?: string | null;
  paid_at_event_marked_by_member_id?: string | null;
}

export function insertRegistration(
  db: BetterSqlite3.Database,
  eventId: string,
  memberId: string,
  o: RegistrationOverrides = {},
): string {
  const id = o.id ?? `reg-test-${uid()}`;
  const registeredAt = o.registered_at ?? nowIso();
  db.prepare(`
    INSERT INTO registrations (
      id, created_at, created_by, updated_at, updated_by, version,
      event_id, member_id, registered_at, registration_type, status,
      attended_at, payment_id, tshirt_size, cancel_reason, canceled_at,
      paid_at_event_at, paid_at_event_marked_by_member_id
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, registeredAt, SYS, registeredAt, SYS,
    eventId, memberId, registeredAt,
    o.registration_type ?? 'competitor',
    o.status ?? 'confirmed',
    o.attended_at ?? null,
    o.payment_id ?? null,
    o.tshirt_size ?? null,
    o.cancel_reason ?? null,
    o.canceled_at ?? null,
    o.paid_at_event_at ?? null,
    o.paid_at_event_marked_by_member_id ?? null,
  );
  return id;
}

// ── Registration discipline selection ────────────────────────────────────────
//
// One division a competitor entered. A competitor registration is confirmed
// only with at least one, so a seeded confirmed competitor carries its entries.

export interface RegistrationDisciplineSelectionOverrides {
  id?: string;
  partner_member_id?: string | null;
  enters_as_amateur?: 0 | 1;
}

export function insertRegistrationDisciplineSelection(
  db: BetterSqlite3.Database,
  registrationId: string,
  disciplineId: string,
  o: RegistrationDisciplineSelectionOverrides = {},
): string {
  const id = o.id ?? `rds-sel-test-${uid()}`;
  db.prepare(`
    INSERT INTO registration_discipline_selections (
      id, created_at, created_by, updated_at, updated_by, version,
      registration_id, discipline_id, partner_member_id,
      enters_as_amateur
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
  `).run(
    id, nowIso(), SYS, nowIso(), SYS,
    registrationId, disciplineId,
    o.partner_member_id ?? null,
    o.enters_as_amateur ?? 0,
  );
  return id;
}

// ── Event registration reminder ledger ───────────────────────────────────────
//
// One pre-event reminder the daily worker enqueued for a registration, keyed by
// the event's start date at send time.

export interface EventRegistrationReminderSentOverrides {
  id?: string;
  event_start_date?: string;
  sent_at?: string;
}

export function insertEventRegistrationReminderSent(
  db: BetterSqlite3.Database,
  registrationId: string,
  o: EventRegistrationReminderSentOverrides = {},
): string {
  const id = o.id ?? `errs-test-${uid()}`;
  const at = o.sent_at ?? nowIso();
  db.prepare(`
    INSERT INTO event_registration_reminder_sent (
      id, created_at, created_by, registration_id, event_start_date, sent_at
    ) VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, at, SYS, registrationId, o.event_start_date ?? at.slice(0, 10), at);
  return id;
}

// ── Event results exception ──────────────────────────────────────────────────
//
// An organizer's request to excuse one division of a sanctioned event from the
// results requirement, waiting by default or already decided.

export interface EventResultsExceptionOverrides {
  id?: string;
  request_reason?: string;
  status?: 'requested' | 'granted' | 'declined';
  decided_by_member_id?: string | null;
  decline_reason?: string | null;
}

export function insertEventResultsException(
  db: BetterSqlite3.Database,
  eventId: string,
  disciplineId: string,
  requestedByMemberId: string,
  o: EventResultsExceptionOverrides = {},
): string {
  const id = o.id ?? `rex-test-${uid()}`;
  const status = o.status ?? 'requested';
  const at = nowIso();
  db.prepare(`
    INSERT INTO event_results_exceptions (
      id, created_at, created_by, updated_at, updated_by, version,
      event_id, discipline_id, requested_by_member_id, request_reason,
      status, decided_at, decided_by_member_id, decline_reason
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, at, requestedByMemberId, at, requestedByMemberId,
    eventId, disciplineId, requestedByMemberId, o.request_reason ?? 'Combined with Open.',
    status, status === 'requested' ? null : at, o.decided_by_member_id ?? null,
    status === 'declined' ? (o.decline_reason ?? 'Not enough reason.') : null,
  );
  return id;
}

// ── Event results reminder ledger ────────────────────────────────────────────
//
// One results reminder the daily worker enqueued to an organizer of an event.

export interface EventResultsReminderSentOverrides {
  id?: string;
  reminder?: 'due' | 'overdue';
  sent_at?: string;
}

export function insertEventResultsReminderSent(
  db: BetterSqlite3.Database,
  eventId: string,
  memberId: string,
  o: EventResultsReminderSentOverrides = {},
): string {
  const id = o.id ?? `ersr-test-${uid()}`;
  const at = o.sent_at ?? nowIso();
  db.prepare(`
    INSERT INTO event_results_reminder_sent (
      id, created_at, created_by, event_id, member_id, reminder, sent_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, at, SYS, eventId, memberId, o.reminder ?? 'due', at);
  return id;
}

// ── Scheduled-job run ────────────────────────────────────────────────────────
//
// One system_job_runs row. A run that is still in flight has no finished_at,
// which is the shape the reaper and the health view both have to survive, so
// finished_at is only defaulted for a terminal status.

export interface SystemJobRunOverrides {
  id?: string;
  job_name?: string;
  started_at?: string;
  finished_at?: string | null;
  status?: 'running' | 'succeeded' | 'failed' | 'aborted';
  details_json?: string;
  last_error?: string | null;
}

export function insertSystemJobRun(db: BetterSqlite3.Database, o: SystemJobRunOverrides = {}): string {
  const id = o.id ?? `jobrun_${uid()}`;
  const startedAt = o.started_at ?? nowIso();
  const status = o.status ?? 'succeeded';
  const finishedAt = o.finished_at !== undefined
    ? o.finished_at
    : (status === 'running' ? null : startedAt);
  db.prepare(`
    INSERT INTO system_job_runs (
      id, created_at, created_by, updated_at, updated_by, version,
      job_name, started_at, finished_at, status, details_json, last_error
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
  `).run(
    id, startedAt, SYS, startedAt, SYS,
    o.job_name ?? 'SYS_Test_Job',
    startedAt,
    finishedAt,
    status,
    o.details_json ?? '{}',
    o.last_error ?? null,
  );
  return id;
}

// ── Reconciliation issue ──────────────────────────────────────────────────────
//
// One discrepancy the nightly reconciliation pass recorded. A test of the pass
// itself drives the pass, which is what raises an issue; this builder is for a
// reader of issues (the admin views, the digest), which needs one to exist.
// A resolved issue carries who resolved it, when and why, as the resolve
// action writes them together.

export interface ReconciliationIssueOverrides {
  id?: string;
  issue_type?: string;
  payment_id?: string | null;
  stripe_payment_intent_id?: string | null;
  stripe_subscription_id?: string | null;
  stripe_invoice_id?: string | null;
  subscription_record_id?: string | null;
  status?: 'outstanding' | 'resolved';
  details_json?: string;
  created_at?: string;
  resolved_at?: string | null;
  resolved_by_member_id?: string | null;
  resolution_notes?: string | null;
  /** Ninety days on by default, the retention the purge applies. */
  expires_at?: string | null;
}

export function insertReconciliationIssue(
  db: BetterSqlite3.Database,
  o: ReconciliationIssueOverrides = {},
): string {
  const id = o.id ?? `recon-test-${uid()}`;
  const createdAt = o.created_at ?? nowIso();
  const status = o.status ?? 'outstanding';
  const resolvedAt = o.resolved_at !== undefined
    ? o.resolved_at
    : (status === 'resolved' ? nowIso() : null);
  db.prepare(`
    INSERT INTO reconciliation_issues (
      id, created_at, created_by, updated_at, updated_by, version,
      issue_type, payment_id, stripe_payment_intent_id, stripe_subscription_id,
      stripe_invoice_id, subscription_record_id, status, details_json,
      resolved_at, resolved_by_member_id, resolution_notes, expires_at
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, createdAt, SYS, resolvedAt ?? createdAt, SYS,
    o.issue_type ?? 'payment_amount_mismatch',
    o.payment_id ?? null,
    o.stripe_payment_intent_id ?? null,
    o.stripe_subscription_id ?? null,
    o.stripe_invoice_id ?? null,
    o.subscription_record_id ?? null,
    status,
    o.details_json ?? '{}',
    resolvedAt,
    o.resolved_by_member_id ?? null,
    o.resolution_notes ?? null,
    o.expires_at !== undefined ? o.expires_at : new Date(Date.now() + 90 * DAY_MS).toISOString(),
  );
  return id;
}
