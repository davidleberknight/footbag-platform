/**
 * Administrator member-management surface: the member lookup, the per-member
 * record, and the corrections reached from it.
 *
 * Covers the four lookup keys and that the lookup reaches members the
 * member-facing search excludes; the record's admin-only content; the name
 * correction including every registration rule it inherits, the audit row's
 * before-and-after values, and that the member's profile URL and provenance
 * tags survive it; the platform account's reserved-word exemption; the tier
 * change and the Active Player expiry correction, including a correction that
 * shortens a standing; and that a correction changing nothing writes nothing.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { isoDaysFromNow, SECOND_MS } from '../fixtures/clock';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember, createMemberAtTier, createTestSessionJwt, insertPersonaNamedGallery,
  insertActivePlayerGrant, insertWorkQueueItem,
} from '../fixtures/factories';
import { flashCookieOf, flashValueOf } from '../fixtures/flashCookie';

const { dbPath } = setTestEnv('3421');

const ADMIN_ID = 'am_admin_001';
const MEMBER_ID = 'am_member_001';
const SYSTEM_ID = 'am_system_001';
const DECEASED_ID = 'am_deceased_001';
const OPTED_OUT_ID = 'am_optout_001';
const RULES_ID = 'am_rules_001';
const UNCHANGED_ID = 'am_unchanged_001';
const TIER_ID = 'am_tier_001';
const AP_ID = 'am_ap_001';
const AP_PAID_ID = 'am_ap_paid_001';
const TIER_CLEAN_ID = 'am_tier_clean_001';
const REPEAT_ID = 'am_repeat_001';
const DIRECTOR_ID = 'am_director_001';

let createApp: Awaited<ReturnType<typeof importApp>>;

function adminCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`;
}

function db<T>(fn: (conn: BetterSqlite3.Database) => T): T {
  const conn = new BetterSqlite3(dbPath);
  try {
    return fn(conn);
  } finally {
    conn.close();
  }
}

function readNames(memberId: string): {
  family_name: string | null;
  given_names: string | null;
  real_name: string;
  display_name: string;
  display_name_normalized: string;
  slug: string | null;
} {
  return db((conn) => conn.prepare(
    `SELECT family_name, given_names, real_name, display_name, display_name_normalized, slug
     FROM members WHERE id = ?`,
  ).get(memberId)) as ReturnType<typeof readNames>;
}

function readAudit(actionType: string, entityId: string): Array<{ reason_text: string | null; metadata_json: string | null }> {
  return db((conn) => conn.prepare(
    `SELECT reason_text, metadata_json FROM audit_entries
     WHERE action_type = ? AND entity_id = ? ORDER BY occurred_at`,
  ).all(actionType, entityId)) as Array<{ reason_text: string | null; metadata_json: string | null }>;
}

function tierOf(memberId: string): string | undefined {
  return (db((conn) => conn.prepare(
    'SELECT tier_status FROM member_tier_current WHERE member_id = ?',
  ).get(memberId)) as { tier_status: string } | undefined)?.tier_status;
}

async function correctName(
  memberId: string,
  body: { given_names?: string; family_name: string; display_name?: string; reason?: string },
): Promise<number> {
  const res = await request(createApp())
    .post(`/admin/members/${memberId}/name/confirm`)
    .set('Cookie', adminCookie())
    .type('form')
    .send({ reason: 'error correction', ...body });
  return res.status;
}

beforeAll(async () => {
  const conn = createTestDb(dbPath);
  insertMember(conn, {
    id: ADMIN_ID, slug: 'am_admin_one', display_name: 'Ada Admin', real_name: 'Ada Admin',
    login_email: 'am-admin@example.com', is_admin: 1,
  });
  insertMember(conn, {
    id: MEMBER_ID, slug: 'am_member_one', display_name: 'Mo Member', real_name: 'Mo Member',
    given_names: 'Mo', family_name: 'Member', login_email: 'am-member@example.com',
  });
  // A gallery whose criteria tag is this member's uploader tag, so the
  // correction has something real keyed on the slug to leave undisturbed.
  insertPersonaNamedGallery(conn, {
    galleryId: 'am_gallery_001', ownerMemberId: MEMBER_ID, ownerSlug: 'am_member_one',
    name: 'Mo Highlights',
  });
  insertMember(conn, {
    id: SYSTEM_ID, slug: 'am_footbag_hacky', display_name: 'Footbag Hacky',
    real_name: 'Footbag Hacky', given_names: null, family_name: null, is_system: 1,
  });
  insertMember(conn, {
    id: DECEASED_ID, slug: 'am_dee_ceased', display_name: 'Dee Ceased', real_name: 'Dee Ceased',
    given_names: 'Dee', family_name: 'Ceased', login_email: 'am-dee@example.com',
    is_deceased: 1, deceased_at: '2026-01-05T00:00:00.000Z',
  });
  insertMember(conn, {
    id: OPTED_OUT_ID, slug: 'am_pria_vate', display_name: 'Pria Vate', real_name: 'Pria Vate',
    given_names: 'Pria', family_name: 'Vate', login_email: 'am-pria@example.com', searchable: 0,
  });
  insertMember(conn, {
    id: RULES_ID, slug: 'am_rhea_rules', display_name: 'Rhea Rules', real_name: 'Rhea Rules',
    given_names: 'Rhea', family_name: 'Rules', login_email: 'am-rules@example.com',
  });
  insertMember(conn, {
    id: UNCHANGED_ID, slug: 'am_una_changed', display_name: 'Una Changed', real_name: 'Una Changed',
    given_names: 'Una', family_name: 'Changed', login_email: 'am-una@example.com',
  });
  insertMember(conn, {
    id: AP_ID, slug: 'am_alan_player', display_name: 'Alan Player', real_name: 'Alan Player',
    given_names: 'Alan', family_name: 'Player', login_email: 'am-alan@example.com',
  });
  insertMember(conn, {
    id: DIRECTOR_ID, slug: 'am_dora_rector', display_name: 'Dora Rector', real_name: 'Dora Rector',
    given_names: 'Dora', family_name: 'Rector', login_email: 'am-dora@example.com',
  });
  createMemberAtTier(conn, {
    id: TIER_ID, slug: 'am_tia_ered', tier: 'tier0',
    memberOverrides: {
      display_name: 'Tia Ered', real_name: 'Tia Ered', given_names: 'Tia', family_name: 'Ered',
      login_email: 'am-tia@example.com',
    },
  });
  createMemberAtTier(conn, {
    id: TIER_CLEAN_ID, slug: 'am_cleo_clean', tier: 'tier0',
    memberOverrides: {
      display_name: 'Cleo Clean', real_name: 'Cleo Clean', given_names: 'Cleo', family_name: 'Clean',
      login_email: 'am-cleo@example.com',
    },
  });
  createMemberAtTier(conn, {
    id: AP_PAID_ID, slug: 'am_paula_paid', tier: 'tier1',
    memberOverrides: {
      display_name: 'Paula Paid', real_name: 'Paula Paid', given_names: 'Paula', family_name: 'Paid',
      login_email: 'am-paula@example.com',
    },
  });
  createMemberAtTier(conn, {
    id: REPEAT_ID, slug: 'am_rita_repeat', tier: 'tier0',
    memberOverrides: {
      display_name: 'Rita Repeat', real_name: 'Rita Repeat', given_names: 'Rita', family_name: 'Repeat',
      login_email: 'am-rita@example.com',
    },
  });
  // More members than the lookup shows at once, so the truncation notice has
  // something to report. They share a display-name word nothing else carries.
  for (const n of Array.from({ length: 30 }, (_, i) => i + 1)) {
    insertMember(conn, {
      id: `am_crowd_${n}`, slug: `am_crowd_${n}`,
      display_name: `Cass Crowder ${n}`, real_name: `Cass Crowder ${n}`,
      given_names: 'Cass', family_name: 'Crowder', login_email: `am-crowd-${n}@example.com`,
    });
  }
  conn.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('the member lookup', () => {
  it('finds a member by exact id, profile URL, login email, and display-name fragment', async () => {
    for (const query of [MEMBER_ID, 'am_member_one', 'am-member@example.com', 'Member']) {
      const res = await request(createApp())
        .get(`/admin/members?q=${encodeURIComponent(query)}`)
        .set('Cookie', adminCookie());
      expect(res.status, `query ${query}`).toBe(200);
      expect(res.text, `query ${query}`).toContain(`/admin/members/${MEMBER_ID}`);
    }
  });

  it('reaches members the member-facing search excludes, and says why each is set apart', async () => {
    const deceased = await request(createApp())
      .get('/admin/members?q=Ceased').set('Cookie', adminCookie());
    expect(deceased.text).toContain(`/admin/members/${DECEASED_ID}`);
    expect(deceased.text).toContain('Deceased');

    const optedOut = await request(createApp())
      .get('/admin/members?q=Vate').set('Cookie', adminCookie());
    expect(optedOut.text).toContain(`/admin/members/${OPTED_OUT_ID}`);
    expect(optedOut.text).toContain('Not in member search');
  });

  // Defect caught: an administrator sees a member's tier in the search and not
  // that they hold an honor, which every other place that shows the tier shows.
  it('shows the honors a member holds beside their tier, and none for a member without', async () => {
    db((conn) => {
      createMemberAtTier(conn, {
        id: 'am_both_honors', slug: 'am_both_honors', tier: 'tier2',
        memberOverrides: { display_name: 'Honora Quixote', real_name: 'Honora Quixote', login_email: 'am-both@example.com', is_hof: 1, is_bap: 1 },
      });
      // One member per honor, so a badge drawn from the other honor's flag shows.
      createMemberAtTier(conn, {
        id: 'am_only_hof', slug: 'am_only_hof', tier: 'tier2',
        memberOverrides: { display_name: 'Hal Quimby', real_name: 'Hal Quimby', login_email: 'am-only-hof@example.com', is_hof: 1 },
      });
      createMemberAtTier(conn, {
        id: 'am_only_bap', slug: 'am_only_bap', tier: 'tier2',
        memberOverrides: { display_name: 'Bea Quillon', real_name: 'Bea Quillon', login_email: 'am-only-bap@example.com', is_bap: 1 },
      });
      createMemberAtTier(conn, {
        id: 'am_no_honors', slug: 'am_no_honors', tier: 'tier2',
        memberOverrides: { display_name: 'Norman Quagmire', real_name: 'Norman Quagmire', login_email: 'am-none@example.com' },
      });
    });
    const badges = async (q: string) => {
      const res = await request(createApp()).get(`/admin/members?q=${q}`).set('Cookie', adminCookie());
      return [...res.text.matchAll(/class="badge badge-tier">([^<]*)</g)].map((m) => m[1]);
    };
    const honored = await badges('Quixote');
    expect(honored).toHaveLength(3);
    expect(honored[0]).toContain('Tier 2');
    expect(honored.slice(1)).toEqual(['Hall of Fame', 'Big Add Posse']);
    expect(await badges('Quimby')).toEqual([honored[0], 'Hall of Fame']);
    expect(await badges('Quillon')).toEqual([honored[0], 'Big Add Posse']);
    expect(await badges('Quagmire')).toEqual([honored[0]]);
  });

  it('asks for more to go on rather than searching a single character', async () => {
    const res = await request(createApp()).get('/admin/members?q=a').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('at least 2 letters');
  });

  it('says the set is truncated rather than reporting a capped count as the whole match', async () => {
    const res = await request(createApp())
      .get('/admin/members?q=Crowder').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Narrow the search');
  });

  it('reports an empty result rather than an error', async () => {
    const res = await request(createApp())
      .get('/admin/members?q=nobodyhasthisname').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('No member matches that search');
  });
});

describe('the member record', () => {
  it('shows the identity, the standing, the account state, and the private contact fields', async () => {
    const res = await request(createApp())
      .get(`/admin/members/${MEMBER_ID}`).set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Mo Member');
    expect(res.text).toContain('am-member@example.com');
    expect(res.text).toContain('/members/am_member_one');
  });

  it('links to the member own slice of the audit log', async () => {
    const res = await request(createApp())
      .get(`/admin/members/${MEMBER_ID}`).set('Cookie', adminCookie());
    // Handlebars escapes the equals sign inside an attribute value, which a
    // browser decodes back before following the link.
    expect(res.text).toContain(`/admin/audit-log?member&#x3D;${MEMBER_ID}`);
  });

  it('warns on a record whose account state changes what the platform does with it', async () => {
    const res = await request(createApp())
      .get(`/admin/members/${DECEASED_ID}`).set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('marked deceased');
    expect(res.text).toContain('sends them no email');
  });

  it('404s an unknown member id', async () => {
    const res = await request(createApp())
      .get('/admin/members/am_no_such_member').set('Cookie', adminCookie());
    expect(res.status).toBe(404);
  });
});

describe('the name correction', () => {
  it('rewrites both recorded names and the display name together', async () => {
    expect(await correctName(MEMBER_ID, {
      given_names: 'Maureen', family_name: 'Memberton', display_name: 'Mo Memberton',
    })).toBe(303);

    const after = readNames(MEMBER_ID);
    expect(after.given_names).toBe('Maureen');
    expect(after.family_name).toBe('Memberton');
    expect(after.real_name).toBe('Maureen Memberton');
    expect(after.display_name).toBe('Mo Memberton');
    expect(after.display_name_normalized).toBe('mo memberton');
  });

  it('leaves the profile URL, the provenance tag, and the gallery keyed on it alone', () => {
    const after = readNames(MEMBER_ID);
    expect(after.slug).toBe('am_member_one');

    // The uploader tag and the gallery criteria are both built from the slug,
    // so a name correction that moved the slug would orphan every one of them.
    const tag = db((conn) => conn.prepare(
      `SELECT tag_normalized FROM tags WHERE tag_normalized = ?`,
    ).get('#by_am_member_one')) as { tag_normalized: string } | undefined;
    expect(tag?.tag_normalized).toBe('#by_am_member_one');

    const galleryTag = db((conn) => conn.prepare(
      `SELECT t.tag_normalized FROM member_galleries g
       JOIN member_gallery_tags gt ON gt.gallery_id = g.id
       JOIN tags t ON t.id = gt.tag_id
       WHERE g.owner_member_id = ?`,
    ).get(MEMBER_ID)) as { tag_normalized: string } | undefined;
    expect(galleryTag?.tag_normalized).toBe('#by_am_member_one');
  });

  it('records the administrator, the reason, and each name before and after', () => {
    const rows = readAudit('member.name_corrected', MEMBER_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0].reason_text).toBe('error correction');
    const meta = JSON.parse(rows[0].metadata_json ?? '{}');
    expect(meta.before.display_name).toBe('Mo Member');
    expect(meta.after.display_name).toBe('Mo Memberton');
    expect(meta.before.family_name).toBe('Member');
    expect(meta.after.family_name).toBe('Memberton');
    expect(meta.fields).toContain('display_name');
  });

  // Defect caught: the notice's key carries the send time, so a retried send of
  // the same correction mails the member twice instead of collapsing onto one.
  it('keys the member notice on the correction it reports, never on a clock', () => {
    const auditIds = db((conn) => conn.prepare(
      `SELECT id FROM audit_entries WHERE action_type = 'member.name_corrected' AND entity_id = ?`,
    ).all(MEMBER_ID)) as Array<{ id: string }>;
    const keys = db((conn) => conn.prepare(
      `SELECT idempotency_key FROM outbox_emails
       WHERE recipient_member_id = ? AND template_key = 'member_record_corrected'`,
    ).all(MEMBER_ID)) as Array<{ idempotency_key: string }>;
    expect(auditIds).toHaveLength(1);
    expect(keys.map((k) => k.idempotency_key)).toEqual([`member_record_corrected:${auditIds[0].id}:${MEMBER_ID}`]);
  });

  // Defect caught: the trail of a name correction leaves out the recorded legal
  // name it replaced, so a wrong correction cannot be put back from the trail.
  it('records the legal name before and after when it changes', () => {
    const meta = JSON.parse(readAudit('member.name_corrected', MEMBER_ID)[0].metadata_json ?? '{}');
    expect(meta.before.real_name).toBe('Mo Member');
    expect(meta.after.real_name).toBe('Maureen Memberton');
    expect(meta.fields).toContain('real_name');
  });

  // Defect caught: the notice says the name on the account is on the account.
  it('says once, in the member\'s notice, what was corrected on their account', () => {
    const mail = db((conn) => conn.prepare(
      `SELECT body_text FROM outbox_emails WHERE recipient_member_id = ? AND template_key = 'member_record_corrected'`,
    ).get(MEMBER_ID)) as { body_text: string };
    expect(mail.body_text.match(/on your account/g)).toHaveLength(1);
    expect(mail.body_text).toContain('corrected the name on your account.');
  });

  // Defect caught: a review that found nothing to change still offers the
  // button that applies it.
  it('offers no confirm button when nothing would change, except the tier change, which records its reason', async () => {
    const review = async (path: string, body: Record<string, string>) => {
      const res = await request(createApp())
        .post(`/admin/members/${UNCHANGED_ID}/${path}`)
        .set('Cookie', adminCookie()).type('form').send({ reason: 'checked against the record', ...body });
      expect(res.status, path).toBe(200);
      return res.text.includes(`action="/admin/members/${UNCHANGED_ID}/${path}/confirm"`);
    };
    const { slug } = readNames(UNCHANGED_ID);
    const names = { given_names: 'Una', family_name: 'Changed', display_name: 'Una Changed' };
    expect(await review('name', names)).toBe(false);
    expect(await review('name', { ...names, given_names: 'Uma', display_name: 'Uma Changed' })).toBe(true);
    expect(await review('slug', { slug: slug! })).toBe(false);
    expect(await review('active-player', { expires_on: '' })).toBe(false);
    expect(await review('tier', { tier: 'tier0' })).toBe(true);
  });

  it('writes nothing at all when the names are the ones already recorded', async () => {
    expect(await correctName(UNCHANGED_ID, {
      given_names: 'Una', family_name: 'Changed', display_name: 'Una Changed',
    })).toBe(303);
    expect(readAudit('member.name_corrected', UNCHANGED_ID)).toHaveLength(0);
  });

  // Defect caught: a misspelled name cannot be put right without inventing a
  // reason, or the review page and the member's email show one nobody gave.
  it('corrects a name with no reason, from the review to the record and the member\'s email', async () => {
    const id = db((conn) => insertMember(conn, {
      id: 'am_name_unsaid', slug: 'am_nan_unsaid', display_name: 'Nan Unsiad', real_name: 'Nan Unsiad',
      given_names: 'Nan', family_name: 'Unsiad', login_email: 'am-unsaid@example.com',
    }));
    const names = { given_names: 'Nan', family_name: 'Unsaid', display_name: 'Nan Unsaid', reason: '  ' };
    const review = await request(createApp())
      .post(`/admin/members/${id}/name`).set('Cookie', adminCookie()).type('form').send(names);
    expect(review.status).toBe(200);
    expect(review.text).toContain('name="reason" value=""');
    expect(review.text).not.toContain('Reason:');

    expect(await correctName(id, names)).toBe(303);
    expect(readNames(id).display_name).toBe('Nan Unsaid');
    expect(readAudit('member.name_corrected', id).map((r) => r.reason_text)).toEqual([null]);
    const mail = db((conn) => conn.prepare(
      `SELECT body_text FROM outbox_emails WHERE recipient_member_id = ? AND template_key = 'member_record_corrected'`,
    ).all(id)) as Array<{ body_text: string }>;
    expect(mail).toHaveLength(1);
    expect(mail[0].body_text).not.toMatch(/note:|null/);
  });

  it('holds a corrected name to every rule a name meets at registration', async () => {
    const refusals: Array<[string, Record<string, string>]> = [
      ['reserved word',      { family_name: 'Official', display_name: 'IFPA Official' }],
      ['digits',             { family_name: 'Rules2', display_name: 'Rules2' }],
      ['no family name',     { family_name: '   ', display_name: 'Rhea' }],
      ['surname not carried', { family_name: 'Rules', display_name: 'Someone Else' }],
      ['mixed scripts',      { family_name: 'Rulеs', display_name: 'Rulеs' }],
    ];
    for (const [label, body] of refusals) {
      const status = await correctName(RULES_ID, body as { family_name: string });
      expect(status, label).toBe(422);
    }
    // Every attempt was refused, so the record still holds what it started with.
    expect(readNames(RULES_ID).display_name).toBe('Rhea Rules');
    expect(readAudit('member.name_corrected', RULES_ID)).toHaveLength(0);
  });

  it('refuses a name that is too long', async () => {
    expect(await correctName(RULES_ID, {
      given_names: 'R'.repeat(60), family_name: 'Rules', display_name: 'Rhea Rules',
    })).toBe(422);
  });

  it('previews the change without writing it', async () => {
    const preview = await request(createApp())
      .post(`/admin/members/${RULES_ID}/name`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ given_names: 'Rhea', family_name: 'Ruleson', display_name: 'Rhea Ruleson', reason: 'error correction' });
    expect(preview.status).toBe(200);
    expect(preview.text).toContain('Rhea Ruleson');
    expect(readNames(RULES_ID).family_name).toBe('Rules');
  });

  it('names the member on the confirmation, since display names are not unique', async () => {
    const preview = await request(createApp())
      .post(`/admin/members/${RULES_ID}/name`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ given_names: 'Rhea', family_name: 'Ruleson', display_name: 'Rhea Ruleson', reason: 'error correction' });
    expect(preview.text).toContain(RULES_ID);
    expect(preview.text).toContain('am_rhea_rules');
  });
});

describe('the platform account', () => {
  it('is reachable and correctable like any other member, reserved word and all', async () => {
    const found = await request(createApp())
      .get('/admin/members?q=Hacky').set('Cookie', adminCookie());
    expect(found.text).toContain(`/admin/members/${SYSTEM_ID}`);

    expect(await correctName(SYSTEM_ID, {
      given_names: 'Footbag', family_name: 'Hackysack', display_name: 'Footbag Hackysack',
    })).toBe(303);
    expect(readNames(SYSTEM_ID).display_name).toBe('Footbag Hackysack');
  });

  it('is the only account the reserved word is allowed for', async () => {
    expect(await correctName(RULES_ID, {
      given_names: 'Footbag', family_name: 'Hackysack', display_name: 'Footbag Hackysack',
    })).toBe(422);
  });
});

describe('the tier change', () => {
  it('changes the tier and records it', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${TIER_ID}/tier/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ tier: 'tier2', reason: 'payment issue resolution' });
    expect(res.status).toBe(303);

    const tier = db((conn) => conn.prepare(
      `SELECT tier_status FROM member_tier_current WHERE member_id = ?`,
    ).get(TIER_ID)) as { tier_status: string } | undefined;
    expect(tier?.tier_status).toBe('tier2');
    expect(readAudit('tier.admin_override', TIER_ID)).toHaveLength(1);
  });

  it('refuses a tier that is not a membership tier', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${TIER_ID}/tier/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ tier: 'tier9', reason: 'error correction' });
    expect(res.status).toBe(422);
  });

  it('refuses director standing here, because one place confers it and this is not it', async () => {
    // Director standing carries a ledger row recording the tier the member
    // returns to, and a badge every surface reads. This path writes neither, so
    // accepting it would leave a former director wearing the badge with nothing
    // able to take it off.
    const res = await request(createApp())
      .post(`/admin/members/${TIER_ID}/tier/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ tier: 'tier3', reason: 'elected to the board' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Honor Tier Grants page');

    const row = db((conn) => conn.prepare(
      `SELECT is_board FROM members WHERE id = ?`,
    ).get(TIER_ID)) as { is_board: number };
    expect(row.is_board).toBe(0);
  });

  it('does not offer director standing in the tier control', async () => {
    const res = await request(createApp())
      .get(`/admin/members/${TIER_ID}`).set('Cookie', adminCookie());
    expect(res.text).not.toContain('value="tier3"');
  });

  // Defect caught: a tier set here on a sitting director takes the tier away but
  // leaves the board badge, which the board page then refuses to remove.
  it('offers no tier control for a current director, and refuses one posted directly', async () => {
    const { setGovernanceTier3 } = await import('../../src/services/membershipTieringService');
    setGovernanceTier3(ADMIN_ID, DIRECTOR_ID, 'elected');
    const standing = () => db((conn) => conn.prepare(
      `SELECT t.tier_status, m.is_board FROM member_tier_current t JOIN members m ON m.id = t.member_id
       WHERE m.id = ?`,
    ).get(DIRECTOR_ID));
    expect(standing()).toEqual({ tier_status: 'tier3', is_board: 1 });

    const page = await request(createApp())
      .get(`/admin/members/${DIRECTOR_ID}`).set('Cookie', adminCookie());
    expect(page.status).toBe(200);
    expect(page.text).not.toContain(`action="/admin/members/${DIRECTOR_ID}/tier"`);
    expect(page.text).toMatch(/director[^<]*<a href="\/admin\/honor-grants">Honor Tier Grants page</);

    for (const path of ['tier', 'tier/confirm']) {
      const res = await request(createApp())
        .post(`/admin/members/${DIRECTOR_ID}/${path}`).set('Cookie', adminCookie())
        .type('form').send({ tier: 'tier2', reason: 'fix' });
      expect(res.status, path).toBe(422);
    }
    expect(standing()).toEqual({ tier_status: 'tier3', is_board: 1 });
    expect(readAudit('tier.admin_override', DIRECTOR_ID)).toHaveLength(0);
  });

  // Defect caught: a member's tier is taken down with nothing to tell them why,
  // or the review lets through an act the write then refuses.
  it('refuses to lower a tier with no reason, at the review and at the write', async () => {
    const before = readAudit('tier.admin_override', TIER_ID).length;
    for (const path of ['tier', 'tier/confirm']) {
      const res = await request(createApp())
        .post(`/admin/members/${TIER_ID}/${path}`)
        .set('Cookie', adminCookie())
        .type('form')
        .send({ tier: 'tier1', reason: '' });
      expect(res.status, path).toBe(422);
      expect(res.text, path).toContain('Enter the reason for this correction.');
    }
    expect(tierOf(TIER_ID)).toBe('tier2');
    expect(readAudit('tier.admin_override', TIER_ID)).toHaveLength(before);
  });

  // Defect caught: a raise is held back for a reason nobody needs, or sending
  // the tier already held with none is reported as a recorded change.
  it('raises a tier with no reason, and answers that nothing would change when sent again', async () => {
    const id = db((conn) => createMemberAtTier(conn, {
      id: 'am_tier_unsaid', slug: 'am_tier_unsaid', tier: 'tier0',
      memberOverrides: { display_name: 'Ty Unsaid', real_name: 'Ty Unsaid', login_email: 'am-ty@example.com' },
    }));
    const send = (path: string) => request(createApp())
      .post(`/admin/members/${id}/${path}`).set('Cookie', adminCookie())
      .type('form').send({ tier: 'tier1', reason: '' });
    const button = `action="/admin/members/${id}/tier/confirm"`;

    expect((await send('tier')).text).toContain(button);
    const raised = await send('tier/confirm');
    expect(raised.status).toBe(303);
    expect(flashValueOf(raised)).toMatch(/:tier_changed$/);
    expect(tierOf(id)).toBe('tier1');
    expect(readAudit('tier.admin_override', id).map((r) => r.reason_text)).toEqual([null]);

    const review = await send('tier');
    expect(review.status).toBe(200);
    expect(review.text).toContain('The member already holds this tier. Nothing would change.');
    expect(review.text).not.toContain(button);
    const again = await send('tier/confirm');
    expect(again.status).toBe(303);
    const landed = await request(createApp())
      .get(`/admin/members/${id}`).set('Cookie', `${adminCookie()}; ${flashCookieOf(again)}`);
    expect(landed.text).toContain('The member already holds this tier. Nothing would change.');
    expect(readAudit('tier.admin_override', id)).toHaveLength(1);
  });

  // Defect caught: markup, a control character or a run of spaces typed into
  // the reason reaches the confirmation step and the tier ledger as typed, or a
  // reason that is only markup passes as one and a tier is lowered with no
  // reason behind it.
  it('carries a cleaned reason from the preview to the ledger, and refuses one that is only markup', async () => {
    const markupOnly = '<script></script><b></b>';
    for (const path of ['tier', 'tier/confirm']) {
      const refused = await request(createApp())
        .post(`/admin/members/${AP_PAID_ID}/${path}`).set('Cookie', adminCookie())
        .type('form').send({ tier: 'tier0', reason: markupOnly });
      expect(refused.status, path).toBe(422);
    }
    expect(tierOf(AP_PAID_ID)).toBe('tier1');
    expect(readAudit('tier.admin_override', AP_PAID_ID)).toHaveLength(0);

    const dirty = '<b>Payment</b> fixed\u0085 at the   desk.';
    const preview = await request(createApp())
      .post(`/admin/members/${TIER_CLEAN_ID}/tier`).set('Cookie', adminCookie())
      .type('form').send({ tier: 'tier1', reason: dirty });
    expect(preview.status).toBe(200);
    expect(preview.text).toContain('name="reason" value="Payment fixed at the desk."');

    const res = await request(createApp())
      .post(`/admin/members/${TIER_CLEAN_ID}/tier/confirm`).set('Cookie', adminCookie())
      .type('form').send({ tier: 'tier1', reason: dirty });
    expect(res.status).toBe(303);
    expect(tierOf(TIER_CLEAN_ID)).toBe('tier1');
    expect(readAudit('tier.admin_override', TIER_CLEAN_ID).map((r) => r.reason_text))
      .toEqual(['Payment fixed at the desk.']);
    const ledger = db((conn) => conn.prepare(
      "SELECT reason_text FROM member_tier_grants WHERE member_id = ? AND change_type = 'correct'",
    ).all(TIER_CLEAN_ID)) as Array<{ reason_text: string | null }>;
    expect(ledger).toEqual([{ reason_text: 'Payment fixed at the desk.' }]);
  });
});

describe('the Active Player expiry correction', () => {
  it('sets an expiry, then shortens it, which no other pathway may do', async () => {
    // Dates relative to today, so the shortened standing is still live whenever
    // this runs. The ledger's current row is the latest by created_at, and two
    // corrections in one millisecond would tie and fall back to the random id,
    // so the clock (Date only, no timers) gives each write its own instant, both
    // in the past so any later case's real-time write is newer still.
    const longer = isoDaysFromNow(300).slice(0, 10);
    const shorter = isoDaysFromNow(30).slice(0, 10);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start - 2 * SECOND_MS);
      const grant = await request(createApp())
        .post(`/admin/members/${AP_ID}/active-player/confirm`)
        .set('Cookie', adminCookie())
        .type('form')
        .send({ expires_on: longer, reason: 'error correction' });
      expect(grant.status).toBe(303);

      vi.setSystemTime(start - SECOND_MS);
      const shorten = await request(createApp())
        .post(`/admin/members/${AP_ID}/active-player/confirm`)
        .set('Cookie', adminCookie())
        .type('form')
        .send({ expires_on: shorter, reason: 'granted in error' });
      expect(shorten.status).toBe(303);
    } finally {
      vi.useRealTimers();
    }

    const current = db((conn) => conn.prepare(
      `SELECT active_player_expires_at FROM member_active_player_current WHERE member_id = ?`,
    ).get(AP_ID)) as { active_player_expires_at: string | null } | undefined;
    expect(current?.active_player_expires_at?.slice(0, 10)).toBe(shorter);
    expect(readAudit('active_player.admin_correction', AP_ID)).toHaveLength(2);
  });

  it('ends the standing when the date is left blank', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${AP_ID}/active-player/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ expires_on: '', reason: 'granted in error' });
    expect(res.status).toBe(303);

    const current = db((conn) => conn.prepare(
      `SELECT active_player_expires_at FROM member_active_player_current WHERE member_id = ?`,
    ).get(AP_ID)) as { active_player_expires_at: string | null } | undefined;
    expect(current?.active_player_expires_at).toBeNull();
  });

  it('writes no ledger row for a member whose tier puts the standing out of reach', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${AP_PAID_ID}/active-player/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ expires_on: isoDaysFromNow(250).slice(0, 10), reason: 'error correction' });
    expect(res.status).toBe(303);
    expect(readAudit('active_player.admin_correction', AP_PAID_ID)).toHaveLength(0);
  });

  // Defect caught: an administrator is walked through a confirm page for a
  // correction the platform then refuses, because the member holds a paid tier.
  it('refuses at the preview, not after it, for a member whose tier puts the standing out of reach', async () => {
    const preview = (id: string) => request(createApp())
      .post(`/admin/members/${id}/active-player`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ expires_on: isoDaysFromNow(250).slice(0, 10), reason: 'error correction' });
    const paid = await preview(AP_PAID_ID);
    expect(paid.status).toBe(422);
    expect(paid.text).not.toContain(`action="/admin/members/${AP_PAID_ID}/active-player/confirm"`);
    const tier0 = await preview(AP_ID);
    expect(tier0.status).toBe(200);
    expect(tier0.text).toContain(`action="/admin/members/${AP_ID}/active-player/confirm"`);
  });

  it('writes nothing when the prefilled form is submitted untouched', async () => {
    // A live standing whose stored instant carries a time of day the date
    // field cannot show, so an untouched submit must not rewrite it.
    const expiresOn = isoDaysFromNow(320).slice(0, 10);
    const expiresAt = `${expiresOn}T11:22:33.444Z`;
    // The stored expiry is a moment; the form offers a date. An administrator
    // who opens the record, fills a reason and submits without touching the date
    // is not asking for a change, and must not silently move the standing.
    const grantedBy = 'am_untouched';
    db((conn) => {
      insertMember(conn, {
        id: grantedBy,
        slug: grantedBy,
        created_at: '2026-01-01T00:00:00.000Z',
        real_name: 'Unt Ouched',
        display_name: 'Unt Ouched',
        family_name: 'Ouched',
        given_names: 'Unt',
        login_email: 'am-untouched@example.com',
        email_verified_at: '2026-01-01T00:00:00.000Z',
        password_hash: 'x',
        bio: '',
        gender: 'undisclosed',
        city: null,
        region: null,
        country: null,
      });
      // A grant written the way an organic one is: a mid-day moment, not an
      // end-of-day one.
      insertActivePlayerGrant(conn, {
        id: 'apg_untouched',
        created_at: '2026-01-01T00:00:00.000Z',
        member_id: grantedBy,
        actor_member_id: null,
        change_type: 'grant',
        old_active_player_expires_at: null,
        new_active_player_expires_at: expiresAt,
        reason_code: 'official_event_attendance',
      });
    });

    const before = readAudit('active_player.admin_correction', grantedBy).length;

    const res = await request(createApp())
      .post(`/admin/members/${grantedBy}/active-player/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ expires_on: expiresOn, reason: 'reviewed, no change intended' });
    expect(res.status).toBe(303);

    expect(readAudit('active_player.admin_correction', grantedBy)).toHaveLength(before);
    const current = db((conn) => conn.prepare(
      `SELECT new_active_player_expires_at AS e FROM active_player_grants WHERE member_id = ?`,
    ).get(grantedBy)) as { e: string };
    expect(current.e).toBe(expiresAt);
  });

  // Defect caught: an administrator must invent a reason to lengthen a standing,
  // or one is cut short or ended with nothing to tell the member why.
  it('lengthens a standing with no reason, and refuses to shorten or end one at the review and at the write', async () => {
    const id = db((conn) => insertMember(conn, {
      id: 'am_ap_unsaid', slug: 'am_ap_unsaid', display_name: 'Ap Unsaid', real_name: 'Ap Unsaid',
      login_email: 'am-ap-unsaid@example.com',
    }));
    const send = (path: string, expiresOn: string) => request(createApp())
      .post(`/admin/members/${id}/${path}`).set('Cookie', adminCookie())
      .type('form').send({ expires_on: expiresOn, reason: '' });
    const expiry = () => (db((conn) => conn.prepare(
      'SELECT active_player_expires_at AS e FROM member_active_player_current WHERE member_id = ?',
    ).get(id)) as { e: string | null }).e?.slice(0, 10);
    const first = isoDaysFromNow(100).slice(0, 10);
    const later = isoDaysFromNow(200).slice(0, 10);

    for (const date of [first, later]) {
      expect((await send('active-player', date)).status, date).toBe(200);
      expect((await send('active-player/confirm', date)).status, date).toBe(303);
    }
    expect(expiry()).toBe(later);
    expect(readAudit('active_player.admin_correction', id).map((r) => r.reason_text)).toEqual([null, null]);

    for (const date of [first, '']) {
      for (const path of ['active-player', 'active-player/confirm']) {
        const refused = await send(path, date);
        expect(refused.status, `${path} ${date}`).toBe(422);
        expect(refused.text, `${path} ${date}`).toContain('Enter the reason for this correction.');
      }
    }
    expect(expiry()).toBe(later);
    expect(readAudit('active_player.admin_correction', id)).toHaveLength(2);
  });

  it('refuses text that is not a date', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${AP_ID}/active-player/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ expires_on: 'next tuesday', reason: 'error correction' });
    expect(res.status).toBe(422);
  });
});

describe('the reason boxes on the record', () => {
  const inputTag = (html: string, id: string): string => new RegExp(`<input[^>]*id="${id}"[^>]*>`).exec(html)?.[0] ?? '';
  const boxValue = (html: string, id: string): string | undefined => / value="([^"]*)"/.exec(inputTag(html, id))?.[1];

  // Defect caught: the browser refuses to send a form whose reason the site
  // does not need.
  it('lets a form be sent without a reason where one may be left out, and not where the act always needs one', async () => {
    const res = await request(createApp()).get(`/admin/members/${REPEAT_ID}`).set('Cookie', adminCookie());
    for (const id of ['name_reason', 'slug_reason', 'tier_reason', 'ap_reason', 'p_reason']) {
      expect(inputTag(res.text, id), id).toContain('name="reason"');
      expect(inputTag(res.text, id), id).not.toContain('required');
    }
    for (const id of ['login_email_reason', 'delete_reason', 'restrict_reason', 'd_reason']) {
      expect(inputTag(res.text, id), id).toContain('required');
    }
  });

  const MESSAGE = 'I now go by Rita Rebound.';
  function contactRequest(over: Partial<Parameters<typeof insertWorkQueueItem>[1]> = {}): string {
    return db((conn) => insertWorkQueueItem(conn, {
      task_type: 'member_contact_request', entity_type: 'member', entity_id: REPEAT_ID,
      opened_at: '2026-12-03T23:30:00.000Z', reason_text: `Display name correction: ${MESSAGE}`, ...over,
    }));
  }
  async function boxes(requestId: string): Promise<{ name?: string; slug?: string; html: string }> {
    const res = await request(createApp())
      .get(`/admin/members/${REPEAT_ID}?request=${encodeURIComponent(requestId)}`).set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    return { name: boxValue(res.text, 'name_reason'), slug: boxValue(res.text, 'slug_reason'), html: res.text };
  }
  const ASKED = 'Requested by the member through the contact form on 3 December 2026.';

  // Defect caught: an administrator answering a member's request has to type
  // that they asked, the wrong form says so, or the member's message is shown.
  it('starts the form the member asked for with their request, never their message', async () => {
    const forName = await boxes(contactRequest());
    expect(forName).toMatchObject({ name: ASKED, slug: '' });
    expect(forName.html).not.toContain(MESSAGE);
    expect(await boxes(contactRequest({ reason_text: `Profile URL correction: ${MESSAGE}` })))
      .toMatchObject({ name: '', slug: ASKED });
  });

  // Defect caught: a correction is recorded as asked for by a member who never
  // asked for it.
  it('fills nothing from a closed request, another member\'s, another kind, or an id that names none', async () => {
    const ids: Record<string, string> = {
      closed: contactRequest({ status: 'resolved', resolved_at: '2026-12-04T00:00:00.000Z', resolved_by_member_id: ADMIN_ID }),
      'another member': contactRequest({ entity_id: MEMBER_ID }),
      'another category': contactRequest({ reason_text: `Question about my membership: ${MESSAGE}` }),
      'another task': contactRequest({ task_type: 'member_link_help_request' }),
      unknown: 'no-such-item',
    };
    for (const [kind, id] of Object.entries(ids)) {
      const page = await boxes(id);
      expect(page, kind).toMatchObject({ name: '', slug: '' });
      expect(page.html, kind).not.toContain('form-error-banner');
    }
  });

  // Defect caught: an administrator empties the box, the name is refused, and
  // the words they removed are back and recorded.
  it('keeps the box as it was sent when the form comes back, even empty', async () => {
    const id = contactRequest();
    const names = { given_names: 'Rita', family_name: 'Repeat', display_name: '' };
    for (const reason of ['', 'Seen on their passport.']) {
      const res = await request(createApp())
        .post(`/admin/members/${REPEAT_ID}/name?request=${id}`).set('Cookie', adminCookie())
        .type('form').send({ ...names, family_name: 'R'.repeat(200), reason });
      expect(res.status).toBe(422);
      expect(boxValue(res.text, 'name_reason')).toBe(reason);
    }
    const { adminMemberService } = await import('../../src/services/adminMemberService');
    const page = adminMemberService.getMemberRecordPage(REPEAT_ID, {
      requestId: id, refusal: { form: 'name', values: { ...names, reason: '' } },
    });
    expect(page.content.reasons.name).toBe('');
  });
});

/**
 * A field posted twice is the form's own refusal: the correction is never
 * applied on whichever copy happened to be read, the record comes back at 422
 * with the message beside the field it names, and nothing about the member
 * moves.
 */
describe('a correction refuses a field posted twice', () => {
  function memberSnapshot(): unknown {
    return db((conn) => conn.prepare('SELECT * FROM members WHERE id = ?').get(REPEAT_ID));
  }

  function auditCount(): number {
    return db((conn) => (conn.prepare(
      'SELECT COUNT(*) AS n FROM audit_entries WHERE entity_id = ?',
    ).get(REPEAT_ID) as { n: number }).n);
  }

  // Each row is a different handler; `fieldId` is the refused field's input on
  // the record. The picture removal's row lives in its own suite, which seeds a
  // picture to remove.
  it.each([
    { path: 'name', body: 'given_names=Rita&given_names=Rina&family_name=Repeat&reason=fix', fieldId: 'given_names' },
    { path: 'name/confirm', body: 'given_names=Rita&given_names=Rina&family_name=Repeat&reason=fix', fieldId: 'given_names' },
    { path: 'slug/confirm', body: 'slug=am_rita_one&slug=am_rita_two&reason=fix', fieldId: 'slug' },
    { path: 'tier/confirm', body: 'tier=tier1&tier=tier2&reason=fix', fieldId: 'tier' },
    { path: 'active-player/confirm', body: `expires_on=${isoDaysFromNow(30).slice(0, 10)}&expires_on=&reason=fix`, fieldId: 'expires_on' },
    { path: 'delete/confirm', body: 'reason=fake&reason=bogus', fieldId: 'delete_reason' },
  ])('POST $path answers 422 and writes nothing', async ({ path, body, fieldId }) => {
    const before = memberSnapshot();
    const auditsBefore = auditCount();

    const res = await request(createApp())
      .post(`/admin/members/${REPEAT_ID}/${path}`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(body);

    expect(res.status).toBe(422);
    const at = res.text.indexOf(`id="${fieldId}"`);
    expect(at, `the record renders the ${fieldId} input`).toBeGreaterThan(-1);
    expect(res.text.slice(at, res.text.indexOf('</div>', at))).toContain('class="form-field-error"');
    expect(memberSnapshot()).toEqual(before);
    expect(auditCount()).toBe(auditsBefore);
  });

  it('brings the refused form back open, holding the values that arrived once', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${REPEAT_ID}/slug/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send('slug=am_rita_typed&reason=one&reason=two');
    expect(res.status).toBe(422);
    const at = res.text.indexOf(`action="/admin/members/${REPEAT_ID}/slug"`);
    expect(res.text.slice(res.text.lastIndexOf('<details', at), at)).toMatch(/<details[^>]* open/);
    expect(res.text).toMatch(/id="slug" name="slug" value="am_rita_typed"/);
    expect(res.text).toMatch(/id="slug_reason" name="reason" value=""/);
  });
});
