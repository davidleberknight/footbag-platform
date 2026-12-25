/**
 * Production administrator bootstrap: the one member the operator named,
 * signed in and submitting the operator-provisioned token within its day,
 * receives is_admin=1 plus the Tier 2 invariant grant plus the
 * admin.bootstrap_grant audit row atomically, and the token parameter is
 * deleted. It works whether or not somebody else still holds the role, because
 * a lost administrator still holds it. A wrong, expired, malformed or
 * unprovisioned token, and a token made for somebody else, all return the same
 * non-revealing result; unauthenticated visitors never reach the form.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import { expectLoggedError } from '../setup-env';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, insertMemberTierGrant, insertSystemConfig, createTestSessionJwt } from '../fixtures/factories';

const { dbPath } = setTestEnv('3085');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let secrets: typeof import('../../src/adapters/secretsAdapter');

const TOKEN_PARAM = '/footbag/development/app/bootstrap/admin_token';
const TOKEN = 'one-shot-bootstrap-token';
const REASON = 'The only administrator cannot be reached; the president asked for this.';
const HOUR_MS = 3_600_000;
const EARLIER = '2026-05-01T00:00:00.000Z';

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, { id: 'boot-claimer', slug: 'boot_claimer', login_email: 'boot@example.com' });
  insertMember(db, { id: 'boot-second', slug: 'boot_second', login_email: 'boot2@example.com' });
  // Many claims per member in one file, so the claim's own limit stays out of
  // the way; its own suite proves the limit.
  insertSystemConfig(db, { config_key: 'bootstrap_claim_rate_limit_max_per_ip', value_json: '500' });
  insertSystemConfig(db, { config_key: 'bootstrap_claim_rate_limit_max_per_member', value_json: '500' });
  createApp = await importApp();
  secrets = await import('../../src/adapters/secretsAdapter');
  secrets.getSecretsAdapter();
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

beforeEach(() => {
  db.prepare('UPDATE members SET is_admin = 0').run();
  db.prepare('DELETE FROM outbox_emails').run();
  stub().clear();
});

function cookieFor(memberId: string): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId })}`;
}

function stub(): NonNullable<ReturnType<typeof secrets.getStubSecretsAdapterForTests>> {
  const s = secrets.getStubSecretsAdapterForTests();
  if (!s) throw new Error('stub secrets adapter not active');
  return s;
}

/** Store what the operator's script stores: one JSON value. */
function provision(member: string, over: Record<string, unknown> = {}): void {
  stub().setSecret(TOKEN_PARAM, JSON.stringify({
    token: TOKEN,
    member,
    reason: REASON,
    expires_at: new Date(Date.now() + 24 * HOUR_MS).toISOString(),
    ...over,
  }));
}

function claim(memberId: string, token = TOKEN) {
  return request(createApp())
    .post('/admin/bootstrap-claim')
    .set('Cookie', cookieFor(memberId))
    .type('form')
    .send({ token });
}

function isAdmin(id: string): number {
  return (db.prepare('SELECT is_admin FROM members WHERE id = ?').get(id) as { is_admin: number }).is_admin;
}

interface AuditRow { reason_text: string; metadata_json: string; actor_type: string }
function grantRows(id: string): AuditRow[] {
  return db.prepare(
    `SELECT reason_text, metadata_json, actor_type FROM audit_entries
     WHERE entity_id = ? AND action_type = 'admin.bootstrap_grant'`,
  ).all(id) as AuditRow[];
}

function mailed(template: string): string[] {
  return (db.prepare(
    'SELECT recipient_member_id AS id FROM outbox_emails WHERE template_key = ?',
  ).all(template) as { id: string }[]).map((r) => r.id).sort();
}

describe('bootstrap claim', () => {
  it('requires sign-in', async () => {
    const res = await request(createApp()).get('/admin/bootstrap-claim');
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/login\?returnTo=/);
  });

  it('rejects a claim before any token is provisioned (non-revealing)', async () => {
    const res = await claim('boot-claimer', 'anything');
    expect(res.status).toBe(422);
    expect(isAdmin('boot-claimer')).toBe(0);
  });

  it('grants admin + Tier 2 + audit atomically on the right token, then consumes the single shot', async () => {
    provision('boot_claimer');

    const wrong = await claim('boot-claimer', 'wrong-token');
    expect(wrong.status).toBe(422);
    expect(isAdmin('boot-claimer')).toBe(0);

    const res = await claim('boot-claimer');
    expect(res.status).toBe(303);

    expect(isAdmin('boot-claimer')).toBe(1);
    const tier = db.prepare('SELECT tier_status FROM member_tier_current WHERE member_id = ?').get('boot-claimer') as { tier_status?: string } | undefined;
    expect(tier?.tier_status).toBe('tier2');
    const rows = grantRows('boot-claimer');
    expect(rows).toHaveLength(1);
    // The operator's reason is why this grant exists; without it a review of
    // the log cannot tell a recovery from an intrusion.
    expect(rows[0].reason_text).toBe(REASON);
    expect(rows[0].actor_type).toBe('system');

    // The parameter is gone, so the same token opens nothing afterwards.
    expect(await stub().getAbsolute(TOKEN_PARAM)).toBeUndefined();
    db.prepare('UPDATE members SET is_admin = 0').run();
    expect((await claim('boot-claimer')).status).toBe(422);
    expect(isAdmin('boot-claimer')).toBe(0);
  });

  // Defect caught: the granted page drawn on the POST itself, so refreshing it
  // posts the spent token again and tells the new administrator it was refused.
  it('redirects a successful claim, and the page it lands on reports the grant once', async () => {
    insertMember(db, { id: 'boot-prg', slug: 'boot_prg', login_email: 'boot-prg@example.com' });
    provision('boot_prg');

    const res = await claim('boot-prg');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/bootstrap-claim');
    const flash = (res.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');

    const landed = await request(createApp()).get('/admin/bootstrap-claim')
      .set('Cookie', `${cookieFor('boot-prg')}; ${flash}`);
    expect(landed.status).toBe(200);
    // The granted state offers the way on and no second token field.
    expect(landed.text).toContain('role="status"');
    expect(landed.text).not.toContain('name="token"');

    const later = await request(createApp()).get('/admin/bootstrap-claim').set('Cookie', cookieFor('boot-prg'));
    expect(later.text).toContain('name="token"');
  });

  // Defect caught: recovery wedged shut in exactly the case it exists for,
  // because a lost administrator (gone quiet, deceased or deleted) still holds
  // the role; or the log not saying who held it when the grant was made, there
  // or in the history of a member who did.
  it('grants while other members still hold the role, removes none of them, and records it in their history', async () => {
    insertMember(db, { id: 'boot-lost', slug: 'boot_lost', login_email: 'boot-lost@example.com', is_admin: 1 });
    insertMember(db, { id: 'boot-gone', slug: 'boot_gone', login_email: 'boot-gone@example.com', is_admin: 1, deleted_at: EARLIER });
    insertMember(db, { id: 'boot-rescuer', slug: 'boot_rescuer', login_email: 'boot-rescuer@example.com' });
    provision('boot_rescuer');

    expect((await claim('boot-rescuer')).status).toBe(303);

    expect(isAdmin('boot-rescuer')).toBe(1);
    expect(isAdmin('boot-lost')).toBe(1);
    expect(isAdmin('boot-gone')).toBe(1);
    const rows = grantRows('boot-rescuer');
    expect(rows).toHaveLength(1);
    const history = await request(createApp()).get('/admin/audit-log?member=boot-lost').set('Cookie', cookieFor('boot-rescuer'));
    expect(history.status).toBe(200);
    expect(history.text).toContain(REASON);
    const held = JSON.parse(rows[0].metadata_json).existing_admins as { member_id: string }[];
    expect(held.map((a) => a.member_id).sort()).toEqual(['boot-gone', 'boot-lost']);
  });

  // Defect caught: the administrators who can still act learn nothing of a role
  // granted behind the pages they manage it on; or the notice reaches somebody
  // who cannot act on it, or is sent to the new administrator as if to others.
  it('mails the new administrator the role notice and every other serving administrator the recovery notice', async () => {
    insertMember(db, { id: 'boot-new', slug: 'boot_new', login_email: 'boot-new@example.com' });
    insertMember(db, { id: 'boot-serving', slug: 'boot_serving', login_email: 'boot-serving@example.com', is_admin: 1 });
    insertMember(db, { id: 'boot-serving2', slug: 'boot_serving2', login_email: 'boot-serving2@example.com', is_admin: 1 });
    insertMember(db, { id: 'boot-dead', slug: 'boot_dead', login_email: 'boot-dead@example.com', is_admin: 1, is_deceased: 1, deceased_at: EARLIER });
    insertMember(db, { id: 'boot-deleted', slug: 'boot_deleted', login_email: 'boot-deleted@example.com', is_admin: 1, deleted_at: EARLIER });
    insertMember(db, { id: 'boot-barred', slug: 'boot_barred', login_email: 'boot-barred@example.com', is_admin: 1, restricted_at: EARLIER });
    provision('boot_new');

    expect((await claim('boot-new')).status).toBe(303);

    expect(mailed('admin_role_granted')).toEqual(['boot-new']);
    expect(mailed('admin_added_by_recovery')).toEqual(['boot-serving', 'boot-serving2']);
  });

  // Defect caught: any one of these grants the role, or answers differently
  // from a wrong token and so tells a guesser what the stored value holds.
  it('answers every refused claim exactly as a wrong token, grants nothing and keeps the token', async () => {
    insertMember(db, { id: 'boot-already', slug: 'boot_already', login_email: 'boot-already@example.com' });
    const page = (text: string) => text.replace(/nonce="[^"]*"|nonce-[^'"]*/g, '');
    provision('boot_second');
    const wrong = await claim('boot-second', 'wrong-token');

    const cases: [string, () => void, string][] = [
      ['another member\'s token', () => provision('boot_claimer'), 'boot-second'],
      ['an expired token', () => provision('boot_second', { expires_at: new Date(Date.now() - 1000).toISOString() }), 'boot-second'],
      ['a bare token with no member or expiry', () => stub().setSecret(TOKEN_PARAM, TOKEN), 'boot-second'],
      ['a value that is not JSON', () => stub().setSecret(TOKEN_PARAM, `{"token":"${TOKEN}"`), 'boot-second'],
      ['a JSON value that is not an object', () => stub().setSecret(TOKEN_PARAM, `"${TOKEN}"`), 'boot-second'],
      ['a JSON null', () => stub().setSecret(TOKEN_PARAM, 'null'), 'boot-second'],
      ['no member', () => provision('boot_second', { member: undefined }), 'boot-second'],
      ['a blank member', () => provision('', {}), 'boot-second'],
      ['no reason', () => provision('boot_second', { reason: undefined }), 'boot-second'],
      ['a blank reason', () => provision('boot_second', { reason: '  ' }), 'boot-second'],
      ['no expiry', () => provision('boot_second', { expires_at: undefined }), 'boot-second'],
      ['an unreadable expiry', () => provision('boot_second', { expires_at: 'tomorrow' }), 'boot-second'],
      ['a token that is not text', () => provision('boot_second', { token: 7 }), 'boot-second'],
      ['a member already an administrator', () => {
        db.prepare('UPDATE members SET is_admin = 1 WHERE id = ?').run('boot-already');
        provision('boot_already');
      }, 'boot-already'],
    ];
    for (const [name, arrange, claimant] of cases) {
      arrange();
      const before = isAdmin(claimant);
      const res = await claim(claimant);
      expect(res.status, name).toBe(422);
      if (claimant === 'boot-second') expect(page(res.text), name).toBe(page(wrong.text));
      else expect(res.text, name).toContain('role="alert"');
      expect(isAdmin(claimant), name).toBe(before);
      expect(grantRows(claimant), name).toEqual([]);
      expect(await stub().getAbsolute(TOKEN_PARAM), name).toBeDefined();
    }
    expect(mailed('admin_role_granted')).toEqual([]);

    // The control: the same claimant with a sound value is granted, so the
    // refusals above are keyed on what was wrong with each. The profile name is
    // compared without regard to capitals.
    provision('Boot_Second');
    expect((await claim('boot-second')).status).toBe(303);
    expect(isAdmin('boot-second')).toBe(1);
  });

  // Defect caught: a token that outlives its day, or one that dies early.
  it('accepts a token still inside its day', async () => {
    insertMember(db, { id: 'boot-late', slug: 'boot_late', login_email: 'boot-late@example.com' });
    provision('boot_late', { expires_at: new Date(Date.now() + 60_000).toISOString() });
    expect((await claim('boot-late')).status).toBe(303);
  });

  // Defect caught: a claimant who already holds Tier 2 (a Hall of Fame or Big
  // Add Posse member, or a paid Tier 2) made administrator with no audit row,
  // because the tier grant it rode on had nothing to grant.
  it('writes the bootstrap audit row for a claimant already at Tier 2', async () => {
    insertMember(db, { id: 'boot-tier2', slug: 'boot_tier2', login_email: 'boot-tier2@example.com' });
    insertMemberTierGrant(db, { member_id: 'boot-tier2', old_tier_status: 'tier0', new_tier_status: 'tier2', reason_code: 'honor.hof_tier2_grant' });
    provision('boot_tier2');

    expect((await claim('boot-tier2')).status).toBe(303);

    expect(isAdmin('boot-tier2')).toBe(1);
    const rows = grantRows('boot-tier2');
    expect(rows).toHaveLength(1);
    // The row says the tier was already held, so it does not claim a grant.
    expect(JSON.parse(rows[0].metadata_json)).toMatchObject({ from: 'tier2', tier2_granted: false, existing_admins: [] });
    // No second Tier 2 ledger row was written for a member who held it.
    const grants = db.prepare(
      `SELECT COUNT(*) AS n FROM member_tier_grants WHERE member_id = 'boot-tier2' AND reason_code = 'admin_bootstrap.admin_tier2'`,
    ).get() as { n: number };
    expect(grants.n).toBe(0);
  });

  // Defect caught: an administrator made by recovery is never told of the work
  // waiting on the team, because the alerts list does not reach them.
  it('puts the new administrator on the administrator alerts list', async () => {
    insertMember(db, { id: 'boot-alerted', slug: 'boot_alerted', login_email: 'boot-alerted@example.com' });
    provision('boot_alerted');
    expect((await claim('boot-alerted')).status).toBe(303);
    expect(db.prepare(
      "SELECT status FROM mailing_list_subscriptions WHERE member_id = 'boot-alerted' AND mailing_list_id = 'admin-alerts'",
    ).all()).toEqual([{ status: 'subscribed' }]);
  });

  // Defect caught: a store that will not delete the token undoes the recovery
  // or tells the new administrator it failed; or nobody learns the token is
  // still open.
  it('keeps the grant when the token cannot be deleted, and raises the operator alarm', async () => {
    insertMember(db, { id: 'boot-stuck', slug: 'boot_stuck', login_email: 'boot-stuck@example.com' });
    provision('boot_stuck');
    const refusing = vi.spyOn(stub(), 'deleteAbsolute').mockRejectedValue(new Error('parameter store unavailable'));
    expectLoggedError(/admin\.bootstrap_token_delete_failed/);
    try {
      expect((await claim('boot-stuck')).status).toBe(303);
    } finally {
      refusing.mockRestore();
    }
    expect(isAdmin('boot-stuck')).toBe(1);
    expect(grantRows('boot-stuck')).toHaveLength(1);
    const raised = db.prepare(
      "SELECT entity_id, metadata_json FROM audit_entries WHERE action_type = 'admin.bootstrap_token_delete_failed'",
    ).all() as Array<{ entity_id: string; metadata_json: string }>;
    expect(raised.map((r) => r.entity_id)).toEqual(['boot-stuck']);
    expect(raised[0].metadata_json).not.toContain(TOKEN);
    expect(await stub().getAbsolute(TOKEN_PARAM)).toBeDefined();
  });

  // Defect caught: the platform's own account, which nobody signs in to, is made
  // an administrator; or the refusal says why and tells a guesser the token was right.
  it('refuses the platform\'s own account, a restricted one and a deceased one as it refuses a wrong token', async () => {
    const { adminBootstrapService } = await import('../../src/services/adminBootstrapService');
    const refused = {
      'boot-platform': { is_system: 1 as const },
      'boot-restricted': { restricted_at: EARLIER },
      'boot-died': { is_deceased: 1 as const, deceased_at: EARLIER },
    };
    for (const [id, over] of Object.entries(refused)) {
      insertMember(db, { id, slug: id.replace('-', '_'), ...over });
      provision(id.replace('-', '_'));
      expect(await adminBootstrapService.claimBootstrapAdmin(id, TOKEN, '192.0.2.7'), id).toEqual({ status: 'invalid' });
      expect(isAdmin(id), id).toBe(0);
      expect(grantRows(id), id).toEqual([]);
      expect(await stub().getAbsolute(TOKEN_PARAM), id).toBeDefined();
    }
  });

  // Defect caught: a Tier 3 director is told claiming makes them Tier 2.
  it('promises Tier 2 only to somebody who holds less', async () => {
    const page = await request(createApp()).get('/admin/bootstrap-claim').set('Cookie', cookieFor('boot-claimer'));
    expect(page.text).toContain('Claiming also makes you a Tier 2 IFPA Organizer Member if you hold less.');
  });

  // Defect caught: one signed-in member guesses at the token without end, or one
  // member's guesses lock out the member the token was made for.
  it('limits the attempts of each member on their own', async () => {
    insertMember(db, { id: 'boot-guesser', slug: 'boot_guesser', login_email: 'boot-guesser@example.com' });
    insertMember(db, { id: 'boot-named', slug: 'boot_named', login_email: 'boot-named@example.com' });
    insertSystemConfig(db, { config_key: 'bootstrap_claim_rate_limit_max_per_member', value_json: '2' });
    provision('boot_named');
    expect((await claim('boot-guesser', 'guess-1')).status).toBe(422);
    expect((await claim('boot-guesser', 'guess-2')).status).toBe(422);
    const blocked = await claim('boot-guesser', 'guess-3');
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
    expect((await claim('boot-named')).status).toBe(303);
  });
});
