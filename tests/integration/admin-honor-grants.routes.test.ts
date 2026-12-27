/**
 * Admin honor-tier grant surface: an admin grants a HoF or BAP honoree their
 * Tier 2 membership when a claim-time grant did not fire. Covers both honors,
 * the two-step confirmation, current-tier display, the duplicate-grant guard
 * (same member + same honor blocked; HoF and BAP independent; concurrent
 * double-submit), the audit/ledger/email side effects, unknown-member and
 * invalid-honor handling, admin authorization, and the Origin-pin (CSRF) gate.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import rawRequest from 'supertest';
import BetterSqlite3 from 'better-sqlite3';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, createMemberAtTier, createTestSessionJwt, insertAuditEntry, insertMemberTierGrant } from '../fixtures/factories';

const { dbPath } = setTestEnv('3143');

const ADMIN_ID = 'hg_admin_001';
const NONADMIN_ID = 'hg_member_001';
const NONADMIN_SLUG = 'hg_member_one';

// One target member per grant assertion: the tier ledger and audit trail are
// append-only, so a member that has received a grant cannot be reset.
const HOF_T0 = 'hg_hof_t0';
const BAP_T2 = 'hg_bap_t2';
const BOTH_T0 = 'hg_both_t0';
const DUP_T0 = 'hg_dup_t0';
const CONC_T0 = 'hg_conc_t0';
const T3_MEMBER = 'hg_t3';
const PREVIEW_T2 = 'hg_preview_t2';
const PREVIEW_DUP = 'hg_preview_dup';
const OTHER_T0 = 'hg_other_t0';
const YEAR_T0 = 'hg_year_t0';
const ADMIN2_ID = 'hg_admin_002';
const BOARD_CLEAN = 'hg_board_clean';

let createApp: Awaited<ReturnType<typeof importApp>>;

function adminCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`;
}
function admin2Cookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN2_ID, role: 'admin' })}`;
}
// The outcome rides a flash cookie across the redirect; the follow-up GET carries
// it the way a browser would.
function flashOf(res: { get(h: string): string[] | undefined }): string | undefined {
  return (res.get('Set-Cookie') ?? []).find((c) => c.startsWith('footbag_flash='))?.split(';')[0];
}
function memberCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: NONADMIN_ID })}`;
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN_ID, slug: 'hg_admin_one', display_name: 'Ada Admin', real_name: 'Ada Admin', login_email: 'hg-admin@example.com', is_admin: 1 });
  insertMember(db, { id: NONADMIN_ID, slug: NONADMIN_SLUG, display_name: 'Mo Member', real_name: 'Mo Member', login_email: 'hg-member@example.com' });
  const t0 = (id: string, name: string) => insertMember(db, { id, slug: id, display_name: name, real_name: name, login_email: `${id}@example.com` });
  t0(HOF_T0, 'Hattie Fame');
  t0(BOTH_T0, 'Bea Oth');
  t0(DUP_T0, 'Dana Up');
  t0(CONC_T0, 'Connie Current');
  t0(PREVIEW_DUP, 'Pree View');
  t0(OTHER_T0, 'Otto Ther');
  t0(YEAR_T0, 'Yara Year');
  insertMember(db, { id: ADMIN2_ID, slug: 'hg_admin_two', display_name: 'Ben Admin', real_name: 'Ben Admin', login_email: 'hg-admin2@example.com', is_admin: 1 });
  createMemberAtTier(db, { id: BAP_T2, slug: BAP_T2, tier: 'tier2', memberOverrides: { display_name: 'Bap Two', real_name: 'Bap Two', login_email: 'hg-bap-t2@example.com' } });
  createMemberAtTier(db, { id: BOARD_CLEAN, slug: BOARD_CLEAN, tier: 'tier1', memberOverrides: { display_name: 'Cleo Board', real_name: 'Cleo Board', login_email: 'hg-board-clean@example.com' } });
  createMemberAtTier(db, { id: PREVIEW_T2, slug: PREVIEW_T2, tier: 'tier2', memberOverrides: { display_name: 'Percy Two', real_name: 'Percy Two', login_email: 'hg-preview-t2@example.com' } });
  createMemberAtTier(db, { id: T3_MEMBER, slug: T3_MEMBER, tier: 'tier3', underlying_tier_status: 'tier1', memberOverrides: { display_name: 'Trey Three', real_name: 'Trey Three', login_email: 'hg-t3@example.com' } });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

// Outbox is not append-only, so clear it for exact per-member email counts.
beforeEach(() => {
  const db = new BetterSqlite3(dbPath);
  db.prepare(`DELETE FROM outbox_emails`).run();
  db.close();
});

function readTier(memberId: string): string {
  const db = new BetterSqlite3(dbPath);
  const row = db.prepare(`SELECT tier_status FROM member_tier_current WHERE member_id = ?`).get(memberId) as { tier_status: string } | undefined;
  db.close();
  return row?.tier_status ?? 'tier0';
}
function countAudit(actionType: string, entityId: string): number {
  const db = new BetterSqlite3(dbPath);
  const row = db.prepare(`SELECT COUNT(*) AS c FROM audit_entries WHERE action_type = ? AND entity_id = ?`).get(actionType, entityId) as { c: number };
  db.close();
  return row.c;
}
function countHonorLedger(memberId: string, reasonCode: string): number {
  const db = new BetterSqlite3(dbPath);
  const row = db.prepare(`SELECT COUNT(*) AS c FROM member_tier_grants WHERE member_id = ? AND reason_code = ?`).get(memberId, reasonCode) as { c: number };
  db.close();
  return row.c;
}
function countOutboxFor(memberId: string): number {
  const db = new BetterSqlite3(dbPath);
  const row = db.prepare(`SELECT COUNT(*) AS c FROM outbox_emails WHERE recipient_member_id = ?`).get(memberId) as { c: number };
  db.close();
  return row.c;
}
function grant(cookie: string, member_id: string, honor: string) {
  return request(createApp()).post('/admin/honor-grants/grant/confirm').set('Cookie', cookie).type('form').send({ member_id, honor });
}

describe('GET /admin/honor-grants', () => {
  it('unauthenticated → 302 to /login', async () => {
    const res = await request(createApp()).get('/admin/honor-grants');
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/login/);
  });
  it('non-admin → 403', async () => {
    const res = await request(createApp()).get('/admin/honor-grants').set('Cookie', memberCookie());
    expect(res.status).toBe(403);
  });
  it('admin → 200 with the grant form', async () => {
    const res = await request(createApp()).get('/admin/honor-grants').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('/admin/honor-grants/grant');
  });
  // Defect caught: a grant taken back as an error still reads in the recent
  // list as a grant standing, because the list showed grants and never their
  // removal.
  it('lists a removal beside the grant it took back', async () => {
    const db = new BetterSqlite3(dbPath);
    const removedId = insertMember(db, { id: 'hg-removed-grant', slug: 'hg_removed_grant' });
    insertAuditEntry(db, {
      action_type: 'tier.hof_grant', actor_type: 'admin', entity_id: removedId,
      occurred_at: '2026-03-01T10:00:00.000Z',
    });
    insertAuditEntry(db, {
      action_type: 'tier.hof_grant_removed', actor_type: 'admin', entity_id: removedId,
      occurred_at: '2026-03-02T10:00:00.000Z',
    });
    db.close();
    const res = await request(createApp()).get('/admin/honor-grants').set('Cookie', adminCookie());
    const recent = res.text.slice(res.text.indexOf('Recent Honor Grants'));
    expect(recent).toContain('<span class="badge">Removed</span>');
    // Both times name their zone, as every time the platform shows does.
    expect(recent).toContain('2026-03-01 10:00:00 UTC');
    expect(recent).toContain('2026-03-02 10:00:00 UTC');
  });

  // The page offers to take a grant back, keyed on a member id typed by hand.
  // Its only listing was a recency feed of grants made, which answers a
  // different question from who holds the honour now.
  it('carries a roster of current holders, empty before any grant is made', async () => {
    const res = await request(createApp()).get('/admin/honor-grants').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Current Hall of Fame (0)');
    expect(res.text).toContain('No member holds the Hall of Fame honor yet.');
    expect(res.text).toContain('Current Big Add Posse (0)');
  });
});

describe('POST /admin/honor-grants/grant (preview)', () => {
  it('names the member and current tier and writes nothing', async () => {
    const res = await request(createApp()).post('/admin/honor-grants/grant').set('Cookie', adminCookie()).type('form').send({ member_id: PREVIEW_T2, honor: 'hof' });
    expect(res.status).toBe(200);
    expect(res.text).toContain('Percy Two');
    expect(res.text).toContain('Tier 2');
    expect(res.text).toContain('/admin/honor-grants/grant/confirm');
    expect(countAudit('tier.hof_grant', PREVIEW_T2)).toBe(0);
  });
  it('an already-granted honor shows already-held with no confirm action', async () => {
    expect((await grant(adminCookie(), PREVIEW_DUP, 'hof')).status).toBe(303);
    const res = await request(createApp()).post('/admin/honor-grants/grant').set('Cookie', adminCookie()).type('form').send({ member_id: PREVIEW_DUP, honor: 'hof' });
    expect(res.status).toBe(200);
    expect(res.text).toContain('already holds');
    expect(res.text).not.toContain('/admin/honor-grants/grant/confirm');
  });
  it('unknown member → 422', async () => {
    const res = await request(createApp()).post('/admin/honor-grants/grant').set('Cookie', adminCookie()).type('form').send({ member_id: 'no_such_member', honor: 'hof' });
    expect(res.status).toBe(422);
  });

  // Defect caught: the grant still accepts a typed profile handle, so the admin
  // is asked for something nobody knows instead of choosing the member by name.
  it('refuses a profile handle posted in place of the chosen member, writing nothing', async () => {
    const res = await request(createApp()).post('/admin/honor-grants/grant').set('Cookie', adminCookie()).type('form').send({ member_id: NONADMIN_SLUG, honor: 'hof' });
    expect(res.status).toBe(422);
    expect(res.text).not.toContain('/admin/honor-grants/grant/confirm');
    expect(countAudit('tier.hof_grant', NONADMIN_ID)).toBe(0);
  });
});

describe('the honor grant and board pickers', () => {
  function post(path: string, fields: Record<string, string>) {
    return request(createApp()).post(path).set('Cookie', adminCookie()).type('form').send(fields);
  }

  // Defect caught: choosing a member drops the honor and year typed beside the
  // search, or the confirm page loses the choice, so the grant lands on the
  // wrong honor or on nobody.
  it('carries the chosen member, honor and year through the grant form to the confirm page', async () => {
    const chose = await post('/admin/honor-grants/grant', { pick: `choose:grant:${PREVIEW_T2}`, pick_q: 'Percy', honor: 'bap', induction_year: '2011' });
    expect(chose.status).toBe(200);
    expect(chose.text).toContain(`<input type="hidden" name="member_id" value="${PREVIEW_T2}" form="honor-grant-form" />`);
    expect(chose.text).toContain('<option value="bap" selected>');
    expect(chose.text).toContain('name="induction_year" value="2011"');
    expect(countAudit('tier.bap_grant', PREVIEW_T2)).toBe(0);

    const preview = await post('/admin/honor-grants/grant', { member_id: PREVIEW_T2, honor: 'bap', induction_year: '2011' });
    expect(preview.status).toBe(200);
    expect(preview.text).toContain(`<input type="hidden" name="member_id" value="${PREVIEW_T2}" />`);
  });

  // Defect caught: the board picker offers a director who already sits on the
  // board, or misses an eligible member, or a search writes something.
  it('the board search leaves out sitting directors and finds an eligible member, writing nothing', async () => {
    const res = await post('/admin/honor-grants/board/set', { pick: 'search:board', pick_q: 'Tre', reason: 'elected' });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(`value="choose:board:${T3_MEMBER}"`);
    expect(res.text).toMatch(/id="board_set_reason" name="reason" value="elected"/);

    const eligible = await post('/admin/honor-grants/board/set', { pick: 'search:board', pick_q: 'Cleo', reason: '' });
    expect(eligible.text).toContain(`value="choose:board:${BOARD_CLEAN}"`);
    expect(countAudit('tier.governance_set', BOARD_CLEAN)).toBe(0);
  });

  // Defect caught: a holder can no longer be reached for a take-back or a
  // board removal once the typed-id forms are gone, because their row carries
  // no form of its own.
  it('puts the take-back and board-removal forms on each holder\'s own row', async () => {
    const db = new BetterSqlite3(dbPath);
    insertMember(db, { id: 'hg_row_hof', slug: 'hg_row_hof', display_name: 'Rowan Hof', real_name: 'Rowan Hof', login_email: 'hg-row-hof@example.com', is_hof: 1 });
    insertMemberTierGrant(db, { member_id: 'hg_row_hof', new_tier_status: 'tier2', reason_code: 'honor.hof_tier2_grant' });
    insertMember(db, { id: 'hg_row_board', slug: 'hg_row_board', display_name: 'Rhea Board', real_name: 'Rhea Board', login_email: 'hg-row-board@example.com', is_board: 1 });
    db.close();
    const page = await request(createApp()).get('/admin/honor-grants').set('Cookie', adminCookie());
    expect(page.status).toBe(200);
    expect(page.text).toMatch(/action="\/admin\/honor-grants\/remove"[^]*?name="member_id" value="hg_row_hof"[^]*?name="honor" value="hof"/);
    expect(page.text).toMatch(/action="\/admin\/honor-grants\/board\/remove"[^]*?name="member_id" value="hg_row_board"/);
  });
  it('invalid honor → 422', async () => {
    const res = await request(createApp()).post('/admin/honor-grants/grant').set('Cookie', adminCookie()).type('form').send({ member_id: PREVIEW_T2, honor: 'nonsense' });
    expect(res.status).toBe(422);
  });
  it('non-admin → 403', async () => {
    const res = await request(createApp()).post('/admin/honor-grants/grant').set('Cookie', memberCookie()).type('form').send({ member_id: PREVIEW_T2, honor: 'hof' });
    expect(res.status).toBe(403);
  });
});

describe('POST /admin/honor-grants/grant/confirm (commit)', () => {
  it('HoF grant: 303, member reaches Tier 2, audited, emailed', async () => {
    const res = await grant(adminCookie(), HOF_T0, 'hof');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/honor-grants');
    expect(readTier(HOF_T0)).toBe('tier2');
    expect(countAudit('tier.hof_grant', HOF_T0)).toBe(1);
    expect(countOutboxFor(HOF_T0)).toBe(1);
  });
  it('BAP grant on a member already Tier 2 for another reason still records the honor', async () => {
    expect(readTier(BAP_T2)).toBe('tier2');
    const res = await grant(adminCookie(), BAP_T2, 'bap');
    expect(res.status).toBe(303);
    expect(readTier(BAP_T2)).toBe('tier2');
    expect(countAudit('tier.bap_grant', BAP_T2)).toBe(1);
  });
  it('a member may hold both HoF and BAP independently', async () => {
    expect((await grant(adminCookie(), BOTH_T0, 'hof')).status).toBe(303);
    expect((await grant(adminCookie(), BOTH_T0, 'bap')).status).toBe(303);
    expect(countHonorLedger(BOTH_T0, 'honor.hof_tier2_grant')).toBe(1);
    expect(countHonorLedger(BOTH_T0, 'honor.bap_tier2_grant')).toBe(1);
  });
  it('a Tier 3 member keeps Tier 3 and records the honor', async () => {
    const res = await grant(adminCookie(), T3_MEMBER, 'bap');
    expect(res.status).toBe(303);
    expect(readTier(T3_MEMBER)).toBe('tier3');
    expect(countAudit('tier.bap_grant', T3_MEMBER)).toBe(1);
  });
  it('a repeated same-honor grant by the same admin reports the first grant: 303, no second ledger row, audit row, or email', async () => {
    // Defect caught: a re-posted grant shows a conflict error for an honour that was granted.
    expect((await grant(adminCookie(), DUP_T0, 'hof')).status).toBe(303);
    const dup = await grant(adminCookie(), DUP_T0, 'hof');
    expect(dup.status).toBe(303);
    expect(countHonorLedger(DUP_T0, 'honor.hof_tier2_grant')).toBe(1);
    expect(countAudit('tier.hof_grant', DUP_T0)).toBe(1);
    expect(countOutboxFor(DUP_T0)).toBe(1);   // only the first grant's email; the duplicate sent none
  });
  it('a grant of an honor another admin already granted says nothing was changed, in the informational tone, and writes nothing', async () => {
    // Defect caught: an admin acting on a stale page sees an error, or a success
    // they did not cause, for an honor a colleague already granted.
    expect((await grant(admin2Cookie(), OTHER_T0, 'hof')).status).toBe(303);
    const res = await grant(adminCookie(), OTHER_T0, 'hof');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/honor-grants');
    const page = await request(createApp())
      .get('/admin/honor-grants')
      .set('Cookie', `${adminCookie()}; ${flashOf(res)!}`);
    expect(page.text).toMatch(/class="form-notice"[^>]*>This member already holds that honor/);
    expect(countHonorLedger(OTHER_T0, 'honor.hof_tier2_grant')).toBe(1);
    expect(countAudit('tier.hof_grant', OTHER_T0)).toBe(1);
    expect(countOutboxFor(OTHER_T0)).toBe(1);
  });
  it('a re-post with a different induction year is not a repeat: the first year stands and the notice says nothing was changed', async () => {
    // Defect caught: a second tab with another year reports success while the badge keeps the first year.
    const withYear = (cookie: string, year: string) => request(createApp())
      .post('/admin/honor-grants/grant/confirm').set('Cookie', cookie).type('form')
      .send({ member_id: YEAR_T0, honor: 'bap', induction_year: year });
    const first = await withYear(adminCookie(), '2010');
    expect(first.status).toBe(303);
    expect(flashOf(first)).toBeUndefined();
    const sameYear = await withYear(adminCookie(), '2010');
    expect(sameYear.status).toBe(303);
    expect(flashOf(sameYear)).toBeUndefined();   // the same submit again: the first outcome, silently
    const otherYear = await withYear(adminCookie(), '2011');
    expect(otherYear.status).toBe(303);
    expect(flashOf(otherYear)).toBeDefined();    // not a repeat: the informational notice
    expect(countAudit('tier.bap_grant', YEAR_T0)).toBe(1);
  });
  it('concurrent double-submit grants exactly once', async () => {
    const [a, b] = await Promise.all([grant(adminCookie(), CONC_T0, 'hof'), grant(adminCookie(), CONC_T0, 'hof')]);
    expect([a.status, b.status]).toEqual([303, 303]);
    expect(countHonorLedger(CONC_T0, 'honor.hof_tier2_grant')).toBe(1);
    expect(countAudit('tier.hof_grant', CONC_T0)).toBe(1);
    expect(countOutboxFor(CONC_T0)).toBe(1);
  });
  it('invalid honor at confirm → 422', async () => {
    const res = await grant(adminCookie(), PREVIEW_T2, 'nonsense');
    expect(res.status).toBe(422);
  });
  it('unknown member at confirm → 422', async () => {
    const res = await grant(adminCookie(), 'no_such_member', 'hof');
    expect(res.status).toBe(422);
  });
  it('non-admin actor → 403, no grant', async () => {
    const res = await grant(memberCookie(), PREVIEW_T2, 'hof');
    expect(res.status).toBe(403);
  });
});

describe('the reason an administrator gives is stored cleaned', () => {
  // Defect caught: markup, a control character or a run of spaces typed into
  // the reason reaches the confirmation step and the audit trail as typed, or a
  // reason that is only markup passes the required check and board standing is
  // conferred with no reason on the record.
  it('carries a cleaned board reason to the audit row, and refuses one that is only markup with nothing written', async () => {
    const markupOnly = '<script></script><b></b>';
    for (const path of ['/admin/honor-grants/board/set', '/admin/honor-grants/board/set/confirm']) {
      const refused = await request(createApp())
        .post(path).set('Cookie', adminCookie())
        .type('form').send({ member_id: BOARD_CLEAN, reason: markupOnly });
      expect(refused.status, path).toBe(422);
    }
    expect(readTier(BOARD_CLEAN)).toBe('tier1');
    expect(countAudit('tier.governance_set', BOARD_CLEAN)).toBe(0);

    const dirty = '<b>Elected</b> at\u0085 the   AGM.';
    const preview = await request(createApp())
      .post('/admin/honor-grants/board/set').set('Cookie', adminCookie())
      .type('form').send({ member_id: BOARD_CLEAN, reason: dirty });
    expect(preview.status).toBe(200);
    expect(preview.text).toContain('name="reason" value="Elected at the AGM."');

    const res = await request(createApp())
      .post('/admin/honor-grants/board/set/confirm').set('Cookie', adminCookie())
      .type('form').send({ member_id: BOARD_CLEAN, reason: dirty });
    expect(res.status).toBe(303);
    expect(readTier(BOARD_CLEAN)).toBe('tier3');
    const db = new BetterSqlite3(dbPath);
    const rows = db.prepare(
      "SELECT reason_text FROM audit_entries WHERE action_type = 'tier.governance_set' AND entity_id = ?",
    ).all(BOARD_CLEAN) as Array<{ reason_text: string | null }>;
    db.close();
    expect(rows).toEqual([{ reason_text: 'Elected at the AGM.' }]);
  });
});

describe('the roster of current holders', () => {
  it('names each holder and the member id the take-back form takes', async () => {
    // The grants above have landed by now, so this reads the same state an
    // administrator would arrive at.
    const res = await request(createApp()).get('/admin/honor-grants').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain(HOF_T0);
    expect(res.text).toContain(BAP_T2);
  });
});

describe('CSRF / Origin-pin gate', () => {
  it('grant POST with a mismatched Origin → 403 (before auth)', async () => {
    const res = await rawRequest(createApp()).post('/admin/honor-grants/grant').set('Cookie', adminCookie()).set('Origin', 'http://evil.example').type('form').send({ member_id: HOF_T0, honor: 'hof' });
    expect(res.status).toBe(403);
  });
  it('confirm POST with a mismatched Origin → 403 (before auth)', async () => {
    const res = await rawRequest(createApp()).post('/admin/honor-grants/grant/confirm').set('Cookie', adminCookie()).set('Origin', 'http://evil.example').type('form').send({ member_id: HOF_T0, honor: 'hof' });
    expect(res.status).toBe(403);
  });
});
