/**
 * Honour grants and board standing, from the administrator honour surface.
 *
 * Covers what a grant is required to produce beyond the tier row: the badge
 * every surface reads, the induction year, and a reason on both the ledger row
 * and the audit row. Covers taking back a grant made in error, which clears the
 * badge and its year unless a claimed competition record carries the same honour,
 * leaves the membership tier alone, and lets the honour be granted again
 * afterwards. Covers board standing set and removed, with the tier
 * reverting to the one recorded on the way in, for an entrant from Tier 0 and an
 * entrant from Tier 2. Covers what each review page says before the act: a
 * director's tier, an honour already held, an impossible year, a badge a claimed
 * record keeps, and who the board form refuses.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember, insertHistoricalPerson, createMemberAtTier, createTier3WithUnderlying, createTestSessionJwt,
  insertMemberTierGrant, insertMembershipDisciplineDecision,
} from '../fixtures/factories';
import { isoDaysFromNow } from '../fixtures/clock';

const { dbPath } = setTestEnv('3433');

const ADMIN_ID = 'hb_admin';
const HOF_ID = 'hb_hof';
const BAP_ID = 'hb_bap';
const UNDO_ID = 'hb_undo';
const BOARD_T0_ID = 'hb_board_t0';
const BOARD_T2_ID = 'hb_board_t2';
const CLAIMED_ID = 'hb_claimed';
const CLAIMED_PERSON_ID = 'hb_person';
const LATE_CLAIM_ID = 'hb_late_claim';
const LATE_CLAIM_PERSON_ID = 'hb_late_person';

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

function honourRow(memberId: string): {
  is_hof: number; is_bap: number; hof_inducted_year: number | null; bap_inducted_year: number | null;
  is_board: number;
} {
  return db((conn) => conn.prepare(
    `SELECT is_hof, is_bap, hof_inducted_year, bap_inducted_year, is_board
     FROM members WHERE id = ?`,
  ).get(memberId)) as ReturnType<typeof honourRow>;
}

function tierOf(memberId: string): string {
  const row = db((conn) => conn.prepare(
    `SELECT tier_status FROM member_tier_current WHERE member_id = ?`,
  ).get(memberId)) as { tier_status: string } | undefined;
  return row?.tier_status ?? 'tier0';
}

function post(path: string, body: Record<string, string>): Promise<{ status: number; text: string }> {
  return request(createApp())
    .post(path).set('Cookie', adminCookie()).type('form').send(body)
    .then((r) => ({ status: r.status, text: r.text }));
}

beforeAll(async () => {
  const conn = createTestDb(dbPath);
  insertMember(conn, {
    id: ADMIN_ID, slug: 'hb_admin', display_name: 'Ada Admin', real_name: 'Ada Admin',
    login_email: 'hb-admin@example.com', is_admin: 1,
  });
  for (const [id, name] of [
    [HOF_ID, 'Hattie Fame'], [BAP_ID, 'Barry Add'], [UNDO_ID, 'Una Undo'],
    [BOARD_T0_ID, 'Bo Zero'],
  ] as const) {
    insertMember(conn, {
      id, slug: id, display_name: name, real_name: name, login_email: `${id}@example.com`,
    });
  }
  // A member whose Hall of Fame honour came from claiming a historical record:
  // the badge and the year are set, and no honour ledger row exists.
  insertHistoricalPerson(conn, {
    person_id: CLAIMED_PERSON_ID, person_name: 'Claire Claimed', hof_member: 1,
    hof_induction_year: 2005,
  });
  insertMember(conn, {
    id: CLAIMED_ID, slug: CLAIMED_ID, display_name: 'Claire Claimed', real_name: 'Claire Claimed',
    login_email: 'hb-claimed@example.com', historical_person_id: CLAIMED_PERSON_ID,
    is_hof: 1, hof_inducted_year: 2005,
  });

  // The record this member claims only after the grant has been made.
  insertHistoricalPerson(conn, {
    person_id: LATE_CLAIM_PERSON_ID, person_name: 'Lyle Late', bap_member: 1,
  });
  insertMember(conn, {
    id: LATE_CLAIM_ID, slug: LATE_CLAIM_ID, display_name: 'Lyle Late', real_name: 'Lyle Late',
    login_email: 'hb-late@example.com',
  });

  createMemberAtTier(conn, {
    id: BOARD_T2_ID, slug: BOARD_T2_ID, tier: 'tier2',
    memberOverrides: {
      display_name: 'Tess Two', real_name: 'Tess Two', login_email: 'hb-t2@example.com',
    },
  });
  conn.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

beforeEach(() => {
  const conn = new BetterSqlite3(dbPath);
  conn.prepare(`DELETE FROM outbox_emails`).run();
  conn.close();
});

describe('granting an honour', () => {
  it('sets the badge and the induction year, not only the tier', async () => {
    const res = await post('/admin/honor-grants/grant/confirm', {
      member_id: HOF_ID, honor: 'hof', induction_year: '2019',
    });
    expect(res.status).toBe(303);

    const row = honourRow(HOF_ID);
    expect(row.is_hof).toBe(1);
    expect(row.hof_inducted_year).toBe(2019);
    expect(tierOf(HOF_ID)).toBe('tier2');
  });

  it('records the Big Add Posse year in its own column, for a member with no historical record', async () => {
    const res = await post('/admin/honor-grants/grant/confirm', {
      member_id: BAP_ID, honor: 'bap', induction_year: '2021',
    });
    expect(res.status).toBe(303);

    const row = honourRow(BAP_ID);
    expect(row.is_bap).toBe(1);
    expect(row.bap_inducted_year).toBe(2021);
    expect(row.is_hof).toBe(0);
  });

  it('writes a composed reason on both the ledger row and the audit row', () => {
    const ledger = db((conn) => conn.prepare(
      `SELECT reason_text FROM member_tier_grants
       WHERE member_id = ? AND reason_code = 'honor.hof_tier2_grant'`,
    ).get(HOF_ID)) as { reason_text: string | null };
    const audit = db((conn) => conn.prepare(
      `SELECT reason_text FROM audit_entries WHERE action_type = 'tier.hof_grant' AND entity_id = ?`,
    ).get(HOF_ID)) as { reason_text: string | null };

    expect(ledger.reason_text).toBe('Hall of Fame induction, 2019');
    expect(audit.reason_text).toBe('Hall of Fame induction, 2019');
  });

  it('refuses a year that is not a four-digit year', async () => {
    const res = await post('/admin/honor-grants/grant/confirm', {
      member_id: UNDO_ID, honor: 'hof', induction_year: 'last summer',
    });
    expect(res.status).toBe(422);
    expect(honourRow(UNDO_ID).is_hof).toBe(0);
  });

  it('refuses a year outside the range the sport has existed in', async () => {
    const res = await post('/admin/honor-grants/grant/confirm', {
      member_id: UNDO_ID, honor: 'hof', induction_year: '1812',
    });
    expect(res.status).toBe(422);
    expect(honourRow(UNDO_ID).is_hof).toBe(0);
  });
});

describe('taking back a grant made in error', () => {
  it('clears the badge and its year, and leaves the membership tier alone', async () => {
    expect((await post('/admin/honor-grants/grant/confirm', {
      member_id: UNDO_ID, honor: 'hof', induction_year: '2020',
    })).status).toBe(303);
    expect(honourRow(UNDO_ID).is_hof).toBe(1);
    expect(tierOf(UNDO_ID)).toBe('tier2');

    const res = await post('/admin/honor-grants/remove/confirm', {
      member_id: UNDO_ID, honor: 'hof', reason: 'granted to the wrong member',
    });
    expect(res.status).toBe(303);

    const row = honourRow(UNDO_ID);
    expect(row.is_hof).toBe(0);
    expect(row.hof_inducted_year).toBeNull();
    // The year is gone from the member, so the log is where it can be read back.
    const removal = db((conn) => conn.prepare(
      "SELECT metadata_json FROM audit_entries WHERE action_type = 'tier.hof_grant_removed' AND entity_id = ?",
    ).get(UNDO_ID)) as { metadata_json: string };
    expect(JSON.parse(removal.metadata_json).changes).toEqual({ induction_year: { before: 2020, after: null } });
    // The member may hold this tier for reasons unconnected to the honour, so a
    // correction to the honour does not reach into it.
    expect(tierOf(UNDO_ID)).toBe('tier2');
  });

  it('leaves the original grant row in the ledger and adds the withdrawal beside it', () => {
    const rows = db((conn) => conn.prepare(
      `SELECT reason_code FROM member_tier_grants WHERE member_id = ? ORDER BY created_at, id`,
    ).all(UNDO_ID)) as Array<{ reason_code: string }>;
    const codes = rows.map((r) => r.reason_code);
    expect(codes).toContain('honor.hof_tier2_grant');
    expect(codes).toContain('honor.hof_grant_removed');
  });

  it('lets the honour be granted again once the mistake is corrected', async () => {
    const res = await post('/admin/honor-grants/grant/confirm', {
      member_id: UNDO_ID, honor: 'hof', induction_year: '2022',
    });
    expect(res.status).toBe(303);
    expect(honourRow(UNDO_ID).hof_inducted_year).toBe(2022);
  });

  it('refuses to take back an honour the member does not hold', async () => {
    const res = await post('/admin/honor-grants/remove', {
      member_id: BAP_ID, honor: 'hof', reason: 'never granted',
    });
    expect(res.status).toBe(422);
  });
});

describe('an honour that came from a claimed historical record', () => {
  it('is not offered for granting, because there is nothing to grant', async () => {
    const res = await post('/admin/honor-grants/grant/confirm', {
      member_id: CLAIMED_ID, honor: 'hof', induction_year: '2005',
    });
    expect(res.status).toBe(409);
    expect(res.text).toContain('claimed historical record');
    // And no ledger row was written that a later correction could act on.
    const rows = db((conn) => conn.prepare(
      `SELECT COUNT(*) AS c FROM member_tier_grants
       WHERE member_id = ? AND reason_code = 'honor.hof_tier2_grant'`,
    ).get(CLAIMED_ID)) as { c: number };
    expect(rows.c).toBe(0);
  });

  it('keeps the badge when the member later claims a record that backs the same honour', async () => {
    // The reachable ordering: an administrator grants the honour first, and the
    // member afterwards claims a historical record carrying the same one. Taking
    // the grant back corrects the grant, but the archive still says they hold
    // the honour, so the badge stays.
    expect((await post('/admin/honor-grants/grant/confirm', {
      member_id: LATE_CLAIM_ID, honor: 'bap', induction_year: '2018',
    })).status).toBe(303);
    expect(honourRow(LATE_CLAIM_ID).is_bap).toBe(1);

    // The claim lands afterwards, linking a record that carries Big Add Posse.
    db((conn) => conn.prepare(
      `UPDATE members SET historical_person_id = ? WHERE id = ?`,
    ).run(LATE_CLAIM_PERSON_ID, LATE_CLAIM_ID));

    const res = await post('/admin/honor-grants/remove/confirm', {
      member_id: LATE_CLAIM_ID, honor: 'bap', reason: 'granted to the wrong member',
    });
    expect(res.status).toBe(303);

    const row = honourRow(LATE_CLAIM_ID);
    expect(row.is_bap).toBe(1);                 // the archive still backs it
    expect(row.bap_inducted_year).toBe(2018);   // and the year it carries stands

    const meta = JSON.parse(db((conn) => conn.prepare(
      `SELECT metadata_json FROM audit_entries
       WHERE action_type = 'tier.bap_grant_removed' AND entity_id = ?`,
    ).get(LATE_CLAIM_ID) as { metadata_json: string }).metadata_json);
    expect(meta.badge_kept_from_claimed_record).toBe(true);
  });
});

describe('board standing', () => {
  it('puts a Tier 0 member on the board and returns them to Tier 1 on the way out', async () => {
    expect((await post('/admin/honor-grants/board/set/confirm', {
      member_id: BOARD_T0_ID, reason: 'elected at the November meeting',
    })).status).toBe(303);

    expect(tierOf(BOARD_T0_ID)).toBe('tier3');
    expect(honourRow(BOARD_T0_ID).is_board).toBe(1);

    expect((await post('/admin/honor-grants/board/remove/confirm', {
      member_id: BOARD_T0_ID, reason: 'term ended',
    })).status).toBe(303);

    expect(tierOf(BOARD_T0_ID)).toBe('tier1');
    expect(honourRow(BOARD_T0_ID).is_board).toBe(0);
  });

  it('returns a Tier 2 entrant to Tier 2 rather than to Tier 1', async () => {
    expect((await post('/admin/honor-grants/board/set/confirm', {
      member_id: BOARD_T2_ID, reason: 'elected at the November meeting',
    })).status).toBe(303);
    expect(tierOf(BOARD_T2_ID)).toBe('tier3');

    expect((await post('/admin/honor-grants/board/remove/confirm', {
      member_id: BOARD_T2_ID, reason: 'term ended',
    })).status).toBe(303);
    expect(tierOf(BOARD_T2_ID)).toBe('tier2');
    expect(honourRow(BOARD_T2_ID).is_board).toBe(0);
  });

  it('a board change submitted twice by the same admin lands once and answers as the first did', async () => {
    // Defect caught: the second confirm of a double submit drew an error page
    // quoting an internal member id, for a change the admin's own first submit made.
    const first = await post('/admin/honor-grants/board/set/confirm', {
      member_id: BOARD_T2_ID, reason: 'elected at the spring meeting',
    });
    expect(first.status).toBe(303);
    const again = await post('/admin/honor-grants/board/set/confirm', {
      member_id: BOARD_T2_ID, reason: 'elected at the spring meeting',
    });
    expect(again.status).toBe(303);
    expect(tierOf(BOARD_T2_ID)).toBe('tier3');
    const sets = db((conn) => conn.prepare(
      `SELECT COUNT(*) AS c FROM audit_entries
       WHERE action_type = 'tier.governance_set' AND entity_id = ? AND reason_text = ?`,
    ).get(BOARD_T2_ID, 'elected at the spring meeting')) as { c: number };
    expect(sets.c).toBe(1);
    // Leave the member as the other cases found them.
    expect((await post('/admin/honor-grants/board/remove/confirm', {
      member_id: BOARD_T2_ID, reason: 'term ended',
    })).status).toBe(303);
  });

  // Defect caught: an election or the end of a term cannot be entered without
  // inventing a reason, or the member's email prints an empty reason line.
  it('sets and clears board standing with no reason, holding none and emailing no reason line', async () => {
    const id = 'hb_board_unsaid';
    db((conn) => insertMember(conn, {
      id, slug: id, display_name: 'Bea Unsaid', real_name: 'Bea Unsaid', login_email: 'hb-unsaid@example.com',
    }));
    for (const [act, action, tier] of [
      ['set', 'tier.governance_set', 'tier3'], ['remove', 'tier.governance_removed', 'tier1'],
    ] as const) {
      expect((await post(`/admin/honor-grants/board/${act}`, { member_id: id, reason: '  ' })).status, act).toBe(200);
      expect((await post(`/admin/honor-grants/board/${act}/confirm`, { member_id: id, reason: '  ' })).status, act).toBe(303);
      expect(tierOf(id), act).toBe(tier);
      expect(db((conn) => conn.prepare(
        'SELECT reason_text FROM audit_entries WHERE action_type = ? AND entity_id = ?',
      ).all(action, id)), act).toEqual([{ reason_text: null }]);
    }
    const mail = db((conn) => conn.prepare(
      "SELECT body_text FROM outbox_emails WHERE recipient_member_id = ? AND template_key = 'tier_change_notice'",
    ).all(id)) as Array<{ body_text: string }>;
    expect(mail).toHaveLength(2);
    for (const m of mail) expect(m.body_text).not.toMatch(/Reason:|null/);
  });

  // Defect caught: an honor is taken off a member with no record of why.
  it('refuses to take back an honour with no reason, at the review and at the write', async () => {
    for (const path of ['/admin/honor-grants/remove', '/admin/honor-grants/remove/confirm']) {
      const res = await post(path, { member_id: HOF_ID, honor: 'hof', reason: '  ' });
      expect(res.status, path).toBe(422);
    }
    expect(honourRow(HOF_ID).is_hof).toBe(1);
    expect(db((conn) => conn.prepare(
      "SELECT id FROM audit_entries WHERE action_type = 'tier.hof_grant_removed' AND entity_id = ?",
    ).all(HOF_ID))).toEqual([]);
  });

  it('shows the tier the member will return to before the standing is set', async () => {
    const res = await post('/admin/honor-grants/board/set', {
      member_id: BOARD_T0_ID, reason: 'elected at the November meeting',
    });
    expect(res.status).toBe(200);
    expect(res.text).toContain('Reverts to on leaving the board');
  });

  // Defect caught: an administrator on the board is told they return to Tier 1,
  // when their role keeps them at Tier 2 and that is what is saved.
  it('shows a sitting administrator returning to Tier 2, which is what they get', async () => {
    const id = 'hb_board_admin';
    db((conn) => createTier3WithUnderlying(conn, {
      id, slug: id, underlying_tier_status: 'tier1',
      memberOverrides: { display_name: 'Bea Both', real_name: 'Bea Both', login_email: 'hb-both@example.com', is_admin: 1, is_board: 1 },
    }));
    const factOf = (text: string, label: string) =>
      new RegExp(`<dt>${label}</dt>\\s*<dd>([^<]*)</dd>`).exec(text)?.[1];

    const preview = await post('/admin/honor-grants/board/remove', { member_id: id, reason: 'term ended' });
    expect(preview.status).toBe(200);
    expect(factOf(preview.text, 'Returns to')).toContain('Tier 2');
    const profile = await request(createApp()).get(`/members/${id}`)
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: id })}`);
    expect(profile.text).toContain('Reverts to Tier 2');
    expect(profile.text).not.toContain('Reverts to Tier 1');

    expect((await post('/admin/honor-grants/board/remove/confirm', { member_id: id, reason: 'term ended' })).status).toBe(303);
    expect(tierOf(id)).toBe('tier2');
  });

  // Defect caught: the review names the tier a director returns to and the
  // removal saves another, because a claim they made was undone while seated.
  it('returns a director whose claim was undone to the tier the review names', async () => {
    const id = 'hb_undone_claim';
    db((conn) => insertMember(conn, {
      id, slug: id, display_name: 'Ulla Undone', real_name: 'Ulla Undone', login_email: 'hb-undone@example.com',
    }));
    const tiering = await import('../../src/services/membershipTieringService');
    const self = { type: 'member' as const, id };
    tiering.applyLegacyClaimGrantInTx(self, id, {
      hasHof: true, hasBap: false, everPaidTier2: false, everPaidTier1Lifetime: false, tier1AnnualActive: false,
    }, {});
    expect((await post('/admin/honor-grants/board/set/confirm', { member_id: id, reason: 'elected' })).status).toBe(303);
    tiering.applyAutoLinkRevertGrantInTx(self, id, {});

    const review = await post('/admin/honor-grants/board/remove', { member_id: id, reason: 'term ended' });
    expect(review.text).toMatch(/<dt>Returns to<\/dt>\s*<dd>Tier 1 /);
    expect((await post('/admin/honor-grants/board/remove/confirm', { member_id: id, reason: 'term ended' })).status).toBe(303);
    expect(tierOf(id)).toBe('tier1');
  });

  // The page offers to take a director off the board, keyed on a member id
  // typed by hand. A page that removes a director has to be able to answer who
  // the directors are; a feed of recent grants answers a different question.
  it('lists the sitting directors, with the id the removal form takes', async () => {
    // Asserted on the member this test controls, and on the board flag of the
    // row it set, rather than on the page's total.
    //
    // The total was the original assertion and it is not this test's to make: it
    // counts every director in the database, so it holds only while every other
    // test in the file has cleaned up after itself, and it fails for a reason
    // that has nothing to do with what this test is about. That is the shape the
    // testing rules forbid — a verdict that depends on state another test left —
    // and it showed up as a failure under the full run that never reproduced
    // when the file ran alone.
    //
    // What this test is actually about is narrower and is what the comment above
    // says: the page can answer who the directors are, and it prints the id the
    // removal form takes. Both are properties of one member.
    // Each write's own status is asserted where it happens, so a refused write
    // fails here, at its cause, rather than as a stale row two steps later.
    expect((await post('/admin/honor-grants/board/set/confirm', {
      member_id: BOARD_T0_ID, reason: 'elected at the November meeting',
    })).status).toBe(303);

    const page = await request(createApp())
      .get('/admin/honor-grants').set('Cookie', adminCookie());
    expect(page.status).toBe(200);
    expect(page.text).toContain(BOARD_T0_ID);
    expect(honourRow(BOARD_T0_ID).is_board).toBe(1);

    expect((await post('/admin/honor-grants/board/remove/confirm', {
      member_id: BOARD_T0_ID, reason: 'term ended',
    })).status).toBe(303);
    const after = await request(createApp())
      .get('/admin/honor-grants').set('Cookie', adminCookie());
    // Gone from the list, which is the removal being visible on the page, and
    // gone from the row, which is it being real.
    expect(after.text).not.toContain(BOARD_T0_ID);
    expect(honourRow(BOARD_T0_ID).is_board).toBe(0);
  });
});

describe('the review of an honour grant', () => {
  // Defect caught: the administrator is told a sitting director drops to Tier 2,
  // when the grant leaves them at Tier 3 and sets only what they return to.
  it('tells a director\'s grant keeps Tier 3 with Tier 2 to return to, and shows any other member moving to Tier 2', async () => {
    db((conn) => {
      createTier3WithUnderlying(conn, {
        id: 'hb_dir', slug: 'hb_dir', underlying_tier_status: 'tier1',
        memberOverrides: { display_name: 'Dina Rector', real_name: 'Dina Rector', login_email: 'hb-dir@example.com', is_board: 1 },
      });
      createMemberAtTier(conn, {
        id: 'hb_one', slug: 'hb_one', tier: 'tier1',
        memberOverrides: { display_name: 'Ona One', real_name: 'Ona One', login_email: 'hb-one@example.com' },
      });
    });
    const director = await post('/admin/honor-grants/grant', { member_id: 'hb_dir', honor: 'hof', induction_year: '' });
    expect(director.status).toBe(200);
    expect(director.text).toMatch(/Tier 3 IFPA Director, unchanged\.[^<]*return to Tier 2 IFPA Organizer Member/);
    expect(director.text).not.toContain('&rarr; Tier 2');

    const other = await post('/admin/honor-grants/grant', { member_id: 'hb_one', honor: 'hof', induction_year: '' });
    expect(other.text).toMatch(/Tier 1[^<]*&rarr; Tier 2/);

    // What was promised is what is saved.
    expect((await post('/admin/honor-grants/grant/confirm', { member_id: 'hb_dir', honor: 'hof', induction_year: '' })).status).toBe(303);
    expect(tierOf('hb_dir')).toBe('tier3');
    expect((await post('/admin/honor-grants/board/remove/confirm', { member_id: 'hb_dir', reason: 'term ended' })).status).toBe(303);
    expect(tierOf('hb_dir')).toBe('tier2');
  });

  // Defect caught: the administrator is promised a congratulations email that is
  // never sent, so nobody tells the member or their family another way.
  it('says whether the member is emailed, for a director and for any other member, as it turns out', async () => {
    const outboxCount = (id: string) => (db((conn) => conn.prepare(
      'SELECT COUNT(*) AS c FROM outbox_emails WHERE recipient_member_id = ?',
    ).get(id)) as { c: number }).c;
    const cases = [
      ['hb_mail_ok', {}, true],
      ['hb_mail_dead', { is_deceased: 1 }, false],
      ['hb_mail_bounced', { email_status: 'bounced' }, false],
    ] as const;
    for (const isDirector of [true, false]) {
      for (const [name, state, emailed] of cases) {
        const id = isDirector ? `${name}_dir` : name;
        const memberOverrides = {
          display_name: 'Mel Mail', real_name: 'Mel Mail', login_email: `${id}@example.com`, ...state,
        };
        db((conn) => isDirector
          ? createTier3WithUnderlying(conn, { id, slug: id, underlying_tier_status: 'tier1', memberOverrides: { ...memberOverrides, is_board: 1 } })
          : insertMember(conn, { id, slug: id, ...memberOverrides }));
        const review = await post('/admin/honor-grants/grant', { member_id: id, honor: 'hof', induction_year: '' });
        expect(review.status, id).toBe(200);
        const paragraph = /<p>(This (?:records|writes) the honor[^<]*)<\/p>/.exec(review.text)?.[1] ?? '';
        expect(paragraph.startsWith('This records'), id).toBe(isDirector);
        expect(paragraph.includes('emails the member a congratulations'), id).toBe(emailed);
        expect(paragraph.endsWith('in the audit trail. The member is not emailed.'), id).toBe(!emailed);

        expect((await post('/admin/honor-grants/grant/confirm', { member_id: id, honor: 'hof', induction_year: '' })).status, id).toBe(303);
        expect(outboxCount(id), id).toBe(emailed ? 1 : 0);
      }
    }
  });

  // Defect caught: a year the grant will refuse reaches a working Yes button,
  // and the refusal then lands on a form that has lost the member and the year.
  it('refuses an impossible year on the form that still holds the member, honour and year', async () => {
    const id = 'hb_year';
    db((conn) => insertMember(conn, {
      id, slug: id, display_name: 'Yuri Year', real_name: 'Yuri Year', login_email: 'hb-year@example.com',
    }));
    for (const year of ['1971', String(new Date().getUTCFullYear() + 1)]) {
      const refused = await post('/admin/honor-grants/grant', { member_id: id, honor: 'bap', induction_year: year });
      expect(refused.status, year).toBe(422);
      expect(refused.text, year).toContain(`<input type="hidden" name="member_id" value="${id}" form="honor-grant-form" />`);
      expect(refused.text, year).toContain('<option value="bap" selected>');
      expect(refused.text, year).toContain(`name="induction_year" value="${year}"`);
      expect(refused.text, year).not.toContain('/admin/honor-grants/grant/confirm');
    }
    // Defect caught: someone inducted this year, the ordinary case, is told the
    // year is impossible.
    for (const year of ['1972', String(new Date().getUTCFullYear())]) {
      const corrected = await post('/admin/honor-grants/grant', { member_id: id, honor: 'bap', induction_year: year });
      expect(corrected.status, year).toBe(200);
      expect(corrected.text, year).toContain('action="/admin/honor-grants/grant/confirm"');
    }
  });

  // Defect caught: a member whose badge came from a claimed record is shown a
  // working Yes button that is always refused.
  it('shows an honour held from a claimed record as already held, and still offers the other honour', async () => {
    const held = await post('/admin/honor-grants/grant', { member_id: CLAIMED_ID, honor: 'hof', induction_year: '' });
    expect(held.status).toBe(200);
    expect(held.text).toContain('Claire Claimed already holds the Hall of Fame honor.');
    expect(held.text).not.toContain('/admin/honor-grants/grant/confirm');
    const other = await post('/admin/honor-grants/grant', { member_id: CLAIMED_ID, honor: 'bap', induction_year: '' });
    expect(other.text).toContain('action="/admin/honor-grants/grant/confirm"');
  });
});

describe('taking back a grant, as the page offers it', () => {
  // Defect caught: a take-back is offered on a badge no grant made, so the
  // administrator types a reason for a form that is always refused.
  it('is offered only where a grant stands, in both lists', async () => {
    db((conn) => {
      for (const [id, name] of [['hb_gave', 'Gail Given'], ['hb_back', 'Beth Back'], ['hb_none', 'Nora None']] as const) {
        insertMember(conn, {
          id, slug: id, display_name: name, real_name: name, login_email: `${id}@example.com`,
          is_hof: 1, is_bap: 1,
        });
      }
      const row = (id: string, honor: string, act: 'tier2_grant' | 'grant_removed', at: string) =>
        insertMemberTierGrant(conn, {
          member_id: id, new_tier_status: 'tier2', reason_code: `honor.${honor}_${act}`,
          change_type: act === 'tier2_grant' ? 'grant' : 'correct', created_at: at,
        });
      for (const honor of ['hof', 'bap']) {
        for (const id of ['hb_gave', 'hb_back']) {
          row(id, honor, 'tier2_grant', '2026-01-01T00:00:00.000Z');
          row(id, honor, 'grant_removed', '2026-01-02T00:00:00.000Z');
        }
        row('hb_gave', honor, 'tier2_grant', '2026-01-03T00:00:00.000Z');
      }
    });
    const page = await request(createApp()).get('/admin/honor-grants').set('Cookie', adminCookie());
    expect(page.status).toBe(200);
    for (const honor of ['hof', 'bap']) {
      const offered = (id: string) => page.text.includes(`id="take_back_${honor}_${id}"`);
      expect(offered('hb_gave'), `${honor} granted, taken back, granted again`).toBe(true);
      expect(offered('hb_back'), `${honor} grant taken back`).toBe(false);
      expect(offered('hb_none'), `${honor} never granted`).toBe(false);
    }
    // Every holder is still listed, form or none.
    expect(page.text).toContain('Nora None');
    expect(page.text).toContain('Beth Back');
  });

  // Defect caught: correcting one mistaken honour strips the member of the other
  // lifetime honour they rightly hold, or of its year; or the list reads the
  // wrong honour's grant and no longer offers the one that stands.
  it.each([
    ['hof', 'bap'],
    ['bap', 'hof'],
  ] as const)('taking back a %s grant leaves the same member\'s %s honour, its year and its own take-back alone', async (taken, kept) => {
    const id = `hb_two_${taken}`;
    db((conn) => insertMember(conn, {
      id, slug: id, display_name: `Tovah ${id}`, real_name: `Tovah ${id}`, login_email: `${id}@example.com`,
    }));
    for (const [honor, induction_year] of [['hof', '2011'], ['bap', '2014']] as const) {
      expect((await post('/admin/honor-grants/grant/confirm', { member_id: id, honor, induction_year })).status).toBe(303);
    }
    expect(honourRow(id)).toMatchObject({ is_hof: 1, hof_inducted_year: 2011, is_bap: 1, bap_inducted_year: 2014 });

    expect((await post('/admin/honor-grants/remove/confirm', {
      member_id: id, honor: taken, reason: 'granted to the wrong member',
    })).status).toBe(303);
    expect(honourRow(id)).toMatchObject(taken === 'hof'
      ? { is_hof: 0, hof_inducted_year: null, is_bap: 1, bap_inducted_year: 2014 }
      : { is_hof: 1, hof_inducted_year: 2011, is_bap: 0, bap_inducted_year: null });

    const page = await request(createApp()).get('/admin/honor-grants').set('Cookie', adminCookie());
    expect(page.text).toContain(`id="take_back_${kept}_${id}"`);
    expect(page.text).not.toContain(`id="take_back_${taken}_${id}"`);
  });

  // Defect caught: the review promises the badge goes, and it stays because the
  // member's claimed record carries the same honour.
  it('says the badge stays where a claimed record carries the honour, and that it goes otherwise', async () => {
    db((conn) => {
      insertHistoricalPerson(conn, { person_id: 'hb_backing_person', person_name: 'Bill Backed', hof_member: 1 });
      insertMember(conn, {
        id: 'hb_backed', slug: 'hb_backed', display_name: 'Bill Backed', real_name: 'Bill Backed',
        login_email: 'hb-backed@example.com', historical_person_id: 'hb_backing_person',
        is_hof: 1, hof_inducted_year: 2001, is_bap: 1,
      });
      insertMemberTierGrant(conn, { member_id: 'hb_backed', new_tier_status: 'tier2', reason_code: 'honor.hof_tier2_grant', created_at: '2026-01-01T00:00:00.000Z' });
      insertMemberTierGrant(conn, { member_id: 'hb_backed', new_tier_status: 'tier2', reason_code: 'honor.bap_tier2_grant', created_at: '2026-01-02T00:00:00.000Z' });
    });
    const send = (step: string, honor: string) =>
      post(`/admin/honor-grants/remove${step}`, { member_id: 'hb_backed', honor, reason: 'granted in error' });

    const kept = await send('', 'hof');
    expect(kept.status).toBe(200);
    expect(kept.text).toContain('The badge and its induction year stay');
    expect(kept.text).not.toContain('It clears the badge');
    expect((await send('/confirm', 'hof')).status).toBe(303);
    expect(honourRow('hb_backed')).toMatchObject({ is_hof: 1, hof_inducted_year: 2001 });

    const cleared = await send('', 'bap');
    expect(cleared.text).toContain('It clears the badge');
    expect(cleared.text).not.toContain('induction year stay');
    expect((await send('/confirm', 'bap')).status).toBe(303);
    expect(honourRow('hb_backed').is_bap).toBe(0);
  });
});

describe('who the board form refuses', () => {
  const SUSPENDED = {
    restricted_at: '2026-01-01T00:00:00.000Z', restriction_reason: 'Board decision', restricted_until: '2099-01-01',
  };
  const REFUSED = [
    ['hb_dead', 'marked deceased', { is_deceased: 1 }],
    ['hb_susp', 'suspended', SUSPENDED],
    ['hb_expelled', 'expelled', { restricted_at: SUSPENDED.restricted_at, restriction_reason: 'Board decision' }],
    ['hb_sys', 'own account', { is_system: 1 }],
  ] as const;

  beforeAll(() => {
    db((conn) => {
      for (const [id, , state] of REFUSED) {
        insertMember(conn, {
          id, slug: id, display_name: `Zelda ${id}`, real_name: `Zelda ${id}`, login_email: `${id}@example.com`, ...state,
        });
      }
      // Expelled, with the deletion that follows still unfinished.
      insertMembershipDisciplineDecision(conn, { member_id: 'hb_expelled', outcome: 'expelled' });
      insertMember(conn, {
        id: 'hb_restr', slug: 'hb_restr', display_name: 'Zelda Restricted', real_name: 'Zelda Restricted',
        login_email: 'hb-restr@example.com', restricted_at: SUSPENDED.restricted_at, restriction_reason: 'Under review',
      });
    });
  });

  // Defect caught: a member whose suspension ends today is told to wait for it
  // to end, until the daily job happens to clear the date. Or the decision that
  // suspended them, which stays on file, is read as an expulsion and refuses
  // them for good.
  it('seats a member whose suspension has reached its end date', async () => {
    const id = 'hb_susp_over';
    const endsToday = isoDaysFromNow(0).slice(0, 10);
    db((conn) => {
      insertMember(conn, {
        id, slug: id, display_name: 'Olga Over', real_name: 'Olga Over', login_email: 'hb-over@example.com',
        ...SUSPENDED, restricted_until: endsToday,
      });
      insertMembershipDisciplineDecision(conn, { member_id: id, outcome: 'suspended', suspended_until: endsToday });
    });
    expect((await post('/admin/honor-grants/board/set', { member_id: id, reason: 'elected' })).status).toBe(200);
    expect((await post('/admin/honor-grants/board/set/confirm', { member_id: id, reason: 'elected' })).status).toBe(303);
    expect(tierOf(id)).toBe('tier3');
  });

  // Defect caught: someone who has died, someone the board has expelled or whose
  // suspension still runs, or the site's own account is seated as a director.
  it.each(REFUSED)('leaves %s out of the search, and refuses them on the review and at the write', async (id, says) => {
    const search = await post('/admin/honor-grants/board/set', { member_id: '', pick: 'search:board', pick_q: 'Zelda', reason: '' });
    expect(search.text).not.toContain(`value="choose:board:${id}"`);
    expect(search.text).toContain('value="choose:board:hb_restr"');

    const review = await post('/admin/honor-grants/board/set', { member_id: id, reason: 'elected' });
    expect(review.status).toBe(422);
    expect(review.text).toMatch(new RegExp(`class="form-error-banner"[^>]*>[^<]*${says}`));
    expect(review.text).toMatch(/id="board_set_reason" name="reason" value="elected"/);

    const write = await post('/admin/honor-grants/board/set/confirm', { member_id: id, reason: 'elected' });
    expect(write.status).toBe(422);
    expect(tierOf(id)).toBe('tier0');
    expect(honourRow(id).is_board).toBe(0);
  });

  // Defect caught: a hold an administrator put on an account is taken for the
  // board's own suspension, and an elected director cannot be seated.
  it('an administrator\'s own restriction does not prevent it', async () => {
    expect((await post('/admin/honor-grants/board/set', { member_id: 'hb_restr', reason: 'elected' })).status).toBe(200);
    expect((await post('/admin/honor-grants/board/set/confirm', { member_id: 'hb_restr', reason: 'elected' })).status).toBe(303);
    expect(tierOf('hb_restr')).toBe('tier3');
  });

  // Defect caught: the refusals reach the way out too, so a director who is
  // suspended or has died can never be taken off the board, or one already
  // seated is answered with a refusal instead of being told they are on it.
  it.each([
    ['hb_seat_susp', SUSPENDED],
    ['hb_seat_dead', { is_deceased: 1 }],
  ] as const)('a sitting director (%s) still reads as on the board, and can be taken off it', async (id, state) => {
    db((conn) => createTier3WithUnderlying(conn, {
      id, slug: id, underlying_tier_status: 'tier1',
      memberOverrides: { display_name: `Sid ${id}`, real_name: `Sid ${id}`, login_email: `${id}@example.com`, is_board: 1, ...state },
    }));
    const again = await post('/admin/honor-grants/board/set', { member_id: id, reason: 'elected' });
    expect(again.status).toBe(422);
    expect(again.text).toMatch(/class="form-error-banner"[^>]*>This member is already on the board/);
    expect((await post('/admin/honor-grants/board/set/confirm', { member_id: id, reason: 'elected' })).status).toBe(303);
    expect(tierOf(id)).toBe('tier3');

    expect((await post('/admin/honor-grants/board/remove', { member_id: id, reason: 'term ended' })).status).toBe(200);
    expect((await post('/admin/honor-grants/board/remove/confirm', { member_id: id, reason: 'term ended' })).status).toBe(303);
    expect(tierOf(id)).toBe('tier1');
    expect(honourRow(id).is_board).toBe(0);
  });
});
