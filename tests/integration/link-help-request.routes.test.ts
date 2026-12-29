/**
 * Member link help-request lifecycle: a member with no surfaced candidate asks
 * for the link through the identity-link category of the contact form, which is
 * the one category an administrator answers by applying a link; the request
 * lands in the admin work queue (one open item per member, with admin-alerts
 * fan-out and a submitted audit event); an admin approves it, which applies the
 * legacy link with admin-vetted evidence and resolves the item atomically, or
 * rejects it with a required reason. Failed approvals (bad target) leave the
 * queue item open. Submission is rate-limited per member. Whether the request
 * is a conflict dispute is detected from the records, never declared.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { flashCookieOf, flashValueOf } from '../fixtures/flashCookie';
import { insertMember, insertLegacyMember, insertHistoricalPerson, insertAuditEntry, insertErasureLog, insertWorkQueueItem, insertNameVariant, createTestSessionJwt } from '../fixtures/factories';

const { dbPath } = setTestEnv('3089');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, {
    id: 'admin-lh', slug: 'admin_lh', login_email: 'admin-lh@example.com', is_admin: 1,
  });
  createApp = await importApp();
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

function cookieFor(memberId: string): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId })}`;
}
function adminCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: 'admin-lh', role: 'admin' })}`;
}

function slugFor(memberId: string): string {
  const row = db.prepare('SELECT slug FROM members WHERE id = ?').get(memberId) as
    | { slug: string }
    | undefined;
  return String(row?.slug ?? memberId);
}

/**
 * The member's one route to an administrator once signing up is behind them.
 * Claiming closes with the onboarding wizard, so the identity-link category of
 * the contact form is what raises the link-help item an administrator resolves
 * by applying the link.
 */
function askAdminToLink(memberId: string, statement: string) {
  return request(createApp())
    .post(`/members/${slugFor(memberId)}/contact-admin`)
    .set('Cookie', cookieFor(memberId))
    .type('form')
    .send({ category: 'identity_link_issue', message: statement });
}

/** The member's open link-help request, on its own admin page. */
function itemPageOf(memberId: string) {
  const item = openItems(memberId).find((i) => i.status === 'open');
  expect(item, `an open link-help request for ${memberId}`).toBeDefined();
  return request(createApp()).get(`/admin/work-queue/${String(item!.id)}`);
}

function openItems(memberId: string): Array<Record<string, unknown>> {
  return db.prepare(`
    SELECT * FROM work_queue_items
    WHERE entity_id = ? AND task_type = 'member_link_help_request'
    ORDER BY created_at
  `).all(memberId) as Array<Record<string, unknown>>;
}

function mailTo(memberId: string): Array<{ subject: string; body_text: string | null }> {
  return db.prepare(`
    SELECT subject, body_text FROM outbox_emails
    WHERE recipient_member_id = ?
    ORDER BY created_at, id
  `).all(memberId) as Array<{ subject: string; body_text: string | null }>;
}

function audits(memberId: string, actionType: string): Array<Record<string, unknown>> {
  return db.prepare(`
    SELECT metadata_json, reason_text FROM audit_entries
    WHERE entity_id = ? AND action_type = ?
  `).all(memberId, actionType) as Array<Record<string, unknown>>;
}

let _n = 0;
/** `realName` matters when the member files a DISPUTE: the service records the
 *  conflicting records it detects by surname at filing time, and the admin
 *  revert may only touch a record the dispute named. A requester whose surname
 *  matches nothing files a dispute that names no record. */
function seedRequester(realName?: string): string {
  _n += 1;
  const id = `lh-member-${_n}`;
  const name = realName ?? `Helper ${_n}`;
  insertMember(db, {
    id, slug: `lh_member_${_n}`, login_email: `${id}@example.com`,
    real_name: name, display_name: name,
  });
  return id;
}

describe('member intake', () => {
  it('raises the link-help item from the identity-link contact category, deduped onto the open item', async () => {
    const memberId = seedRequester();
    const res = await askAdminToLink(memberId, 'I competed at Worlds 2003 as Helper.');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/members/${slugFor(memberId)}/contact-admin`);

    const items = openItems(memberId);
    expect(items).toHaveLength(1);
    expect(items[0].status).toBe('open');
    const payload = JSON.parse(String(items[0].reason_text)) as Record<string, unknown>;
    expect(payload.statement).toBe('I competed at Worlds 2003 as Helper.');
    expect(payload.is_dispute).toBe(false);
    // The queue item is the record of an ordinary request; only a dispute is audited.
    expect(audits(memberId, 'claim.dispute_opened')).toHaveLength(0);

    // Re-submit collapses onto the open item rather than stacking a second.
    const again = await askAdminToLink(memberId, 'Second message.');
    expect(again.status).toBe(303);
    expect(openItems(memberId)).toHaveLength(1);
  });

  it('leaves every other contact category on the contact-request queue', async () => {
    // Only the identity-link category is answered by applying a link, so it is
    // the only one that leaves the ordinary contact queue.
    const memberId = seedRequester();
    const res = await request(createApp())
      .post(`/members/${slugFor(memberId)}/contact-admin`)
      .set('Cookie', cookieFor(memberId))
      .type('form')
      .send({ category: 'tier_status_question', message: 'Is my Tier 2 recorded?' });
    expect(res.status).toBe(303);
    expect(openItems(memberId)).toHaveLength(0);

    const contactRows = db.prepare(`
      SELECT id FROM work_queue_items
      WHERE entity_id = ? AND task_type = 'member_contact_request'
    `).all(memberId) as Array<Record<string, unknown>>;
    expect(contactRows).toHaveLength(1);
  });

  it('classifies a request as a dispute from the records, not from anything the member declares', async () => {
    // The member never says "this is a dispute": the form carries no such
    // control. The platform detects that another account already holds a record
    // this member's own surname reaches, and binds the dispute to those records
    // so a later admin revert can only touch what was actually detected.
    const holderId = seedRequester();
    const requesterId = seedRequester('Detected Conflict');
    const personId = insertHistoricalPerson(db, {
      person_id: 'hp-detected-dispute', person_name: 'Held Conflict', hof_member: 1,
    });
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(personId, holderId);

    await askAdminToLink(requesterId, 'One of those records is mine.');

    const payload = JSON.parse(String(openItems(requesterId)[0].reason_text)) as Record<string, unknown>;
    expect(payload.is_dispute).toBe(true);
    expect(payload.disputed_historical_person_ids).toContain(personId);
    expect((payload.disputed_record_holders as Record<string, string>)[personId]).toBe(holderId);
  });

  it('a record the requester already holds is never filed as a dispute against them', async () => {
    // Defect caught: a member who holds one record and asks for another to be
    // linked is filed as disputing their own record, with a permanent dispute
    // audit row, and an administrator upholding that "dispute" strips their link.
    const requesterId = seedRequester('Ownrecord Holder');
    const personId = insertHistoricalPerson(db, {
      person_id: 'hp-own-held-record', person_name: 'Ownrecord Holder', hof_member: 1,
    });
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(personId, requesterId);

    const res = await askAdminToLink(requesterId, 'Please also link my old footbag.org account.');
    expect(res.status).toBe(303);

    const payload = JSON.parse(String(openItems(requesterId)[0].reason_text)) as Record<string, unknown>;
    expect(payload.is_dispute).toBe(false);
    expect(payload.disputed_historical_person_ids).toEqual([]);
    expect(audits(requesterId, 'claim.dispute_opened')).toHaveLength(0);
  });

  it('a requester holding one record and reaching another member\'s disputes only the other', async () => {
    // Defect caught: the requester's own record is listed beside the genuinely
    // held one, so the administrator's revert may strip the requester's own link.
    const holderId = seedRequester();
    const requesterId = seedRequester('Twofold Sharedname');
    const ownId = insertHistoricalPerson(db, {
      person_id: 'hp-twofold-own', person_name: 'Twofold Sharedname', hof_member: 1,
    });
    const otherId = insertHistoricalPerson(db, {
      person_id: 'hp-twofold-other', person_name: 'Other Sharedname', hof_member: 1,
    });
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(ownId, requesterId);
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(otherId, holderId);

    await askAdminToLink(requesterId, 'The other Sharedname record is mine too.');

    const payload = JSON.parse(String(openItems(requesterId)[0].reason_text)) as Record<string, unknown>;
    expect(payload.is_dispute).toBe(true);
    expect(payload.disputed_historical_person_ids).toEqual([otherId]);
    expect((payload.disputed_record_holders as Record<string, string>)[otherId]).toBe(holderId);
  });

  it('adding detail after a dispute does not withdraw the dispute', async () => {
    // A later submission collapses onto the same open item. Treating it as a
    // withdrawal would blank the record set an administrator's revert is bound
    // to, leaving a dispute that can never be resolved. The flag and the records
    // carry forward even once the conflict itself is gone.
    const holderId = seedRequester();
    const requesterId = seedRequester('Persisting Dispute');
    const personId = insertHistoricalPerson(db, {
      person_id: 'hp-persisting-dispute', person_name: 'Held Dispute', hof_member: 1,
    });
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(personId, holderId);

    await askAdminToLink(requesterId, 'One of those records is mine.');
    const disputed = JSON.parse(String(openItems(requesterId)[0].reason_text)) as Record<string, unknown>;
    expect(disputed.is_dispute).toBe(true);

    // The holder walks away from the record, so detection would now find
    // nothing; the standing dispute must survive that.
    db.prepare('UPDATE members SET historical_person_id = NULL WHERE id = ?').run(holderId);
    await askAdminToLink(requesterId, 'Here is more detail about which one.');

    const items = openItems(requesterId);
    expect(items).toHaveLength(1);
    const after = JSON.parse(String(items[0].reason_text)) as Record<string, unknown>;
    expect(after.statement).toBe('Here is more detail about which one.');
    expect(after.is_dispute).toBe(true);
    // The dispute pair marks the transition, so re-filing does not stack a copy.
    expect(audits(requesterId, 'claim.dispute_opened')).toHaveLength(1);
  });

  // Defect caught: one claim that took both an old account and its competition
  // record is listed twice, so the trail reads as two contested claims.
  it('names a contested claim once in the audit row though it took two records', async () => {
    const { identityAccessService } = await import('../../src/services/identityAccessService');
    insertLegacyMember(db, { legacy_member_id: 'LM-one-claim', real_name: 'Old Onceclaimed' });
    insertHistoricalPerson(db, {
      person_id: 'hp-one-claim', person_name: 'Record Onceclaimed', legacy_member_id: 'LM-one-claim',
    });
    const holderId = seedRequester('Holder Onceclaimed');
    identityAccessService.claimLegacyAccount(holderId, 'LM-one-claim');
    const requesterId = seedRequester('Rival Onceclaimed');

    await askAdminToLink(requesterId, 'Those are mine.');

    const [opened] = audits(requesterId, 'claim.dispute_opened');
    const metadata = JSON.parse(String(opened.metadata_json)) as Record<string, string[]>;
    expect(metadata.disputed_legacy_member_ids).toEqual(['LM-one-claim']);
    expect(metadata.disputed_historical_person_ids).toEqual(['hp-one-claim']);
    expect(metadata.original_claim_audit_ids).toHaveLength(1);
  });

  it("keeps the member's own words out of the append-only audit ledger", async () => {
    // The audit ledger is trigger-protected append-only and exempt from PII
    // purge, so member-authored free text lives only in the mutable work-queue
    // row; the audit row carries linkage and the dispute flag.
    const memberId = seedRequester();
    const res = await askAdminToLink(
      memberId, 'These tournament results are mine, I was oldhandle@old.example.com.',
    );
    expect(res.status).toBe(303);

    const item = openItems(memberId)[0];
    const payload = JSON.parse(String(item.reason_text)) as Record<string, unknown>;
    expect(String(payload.statement)).toContain('oldhandle@old.example.com');

    // The statement is the member's own words and stays out of the
    // purge-exempt audit log.
    const allAudit = db.prepare('SELECT reason_text, metadata_json FROM audit_entries').all();
    expect(JSON.stringify(allAudit)).not.toContain('oldhandle');
  });

  it('rejects an empty message with an inline 422 and raises nothing', async () => {
    const memberId = seedRequester();
    const res = await askAdminToLink(memberId, '   ');
    expect(res.status).toBe(422);
    expect(res.text).toContain('Message is required');
    expect(openItems(memberId)).toHaveLength(0);
  });

  it('counts against the same three open requests as any other kind the member raised', async () => {
    // The cap is on what the member asked of an administrator, whichever queue
    // the answer comes back through. Routing identity-link requests to their own
    // task type must not hand the member a fourth slot.
    const memberId = seedRequester();
    for (let i = 0; i < 3; i += 1) {
      insertWorkQueueItem(db, {
        entity_id: memberId, task_type: 'member_contact_request', status: 'open',
      });
    }
    const res = await askAdminToLink(memberId, 'And now my records, please.');
    expect(res.status).toBe(429);
    expect(res.text).toContain('already have 3 open requests');
    expect(openItems(memberId)).toHaveLength(0);
  });

  it('an open link request occupies one of the three, blocking a further contact request', async () => {
    // The reverse direction of the rule above. An open link-help row has to take
    // a slot from the ordinary contact form too, or the cap is three plus one.
    const memberId = seedRequester();
    await askAdminToLink(memberId, 'My records, please.');
    for (let i = 0; i < 2; i += 1) {
      insertWorkQueueItem(db, {
        entity_id: memberId, task_type: 'member_contact_request', status: 'open',
      });
    }
    const res = await request(createApp())
      .post(`/members/${slugFor(memberId)}/contact-admin`)
      .set('Cookie', cookieFor(memberId))
      .type('form')
      .send({ category: 'tier_status_question', message: 'And my tier?' });
    expect(res.status).toBe(429);
    expect(res.text).toContain('already have 3 open requests');
  });

  it('frees a slot as each request is answered', async () => {
    // An answered request is no longer waiting on an administrator, so it must
    // stop occupying a slot; counting resolved rows would cap a member for life.
    const memberId = seedRequester();
    await askAdminToLink(memberId, 'My records, please.');
    insertWorkQueueItem(db, {
      entity_id: memberId, task_type: 'member_contact_request', status: 'open',
    });
    insertWorkQueueItem(db, {
      entity_id: memberId, task_type: 'member_contact_request', status: 'resolved',
    });
    insertWorkQueueItem(db, {
      entity_id: memberId, task_type: 'member_contact_request', status: 'dismissed',
    });
    const res = await request(createApp())
      .post(`/members/${slugFor(memberId)}/contact-admin`)
      .set('Cookie', cookieFor(memberId))
      .type('form')
      .send({ category: 'tier_status_question', message: 'Two open, so there is room.' });
    expect(res.status).toBe(303);
  });

  it('lets a member at the cap correct the link request they already have open', async () => {
    // A second identity-link submission replaces the payload on the open row
    // rather than opening another, so it cannot push them past the cap. Refusing
    // it would strand a member at the cap who came back to correct the one
    // request an administrator most needs to understand.
    const memberId = seedRequester();
    await askAdminToLink(memberId, 'First attempt at explaining.');
    for (let i = 0; i < 2; i += 1) {
      insertWorkQueueItem(db, {
        entity_id: memberId, task_type: 'member_contact_request', status: 'open',
      });
    }
    const res = await askAdminToLink(memberId, 'Clearer explanation of the same thing.');
    expect(res.status).toBe(303);
    const items = openItems(memberId);
    expect(items).toHaveLength(1);
    const payload = JSON.parse(String(items[0].reason_text)) as Record<string, unknown>;
    expect(payload.statement).toBe('Clearer explanation of the same thing.');
  });

  it('never counts work the platform raised about the member', async () => {
    // Those items are not the member's to clear, so counting them would let a
    // run of payment tasks silence someone who has asked for nothing.
    // Two of the member's own slots are already spent, so the third is the only
    // one left: if a single platform-raised row were counted, this would be
    // refused.
    const memberId = seedRequester();
    for (const taskType of ['unattributed_refund', 'partial_refund_review', 'admin_loss_recruitment']) {
      insertWorkQueueItem(db, { entity_id: memberId, task_type: taskType, status: 'open' });
    }
    for (let i = 0; i < 2; i += 1) {
      insertWorkQueueItem(db, {
        entity_id: memberId, task_type: 'member_contact_request', status: 'open',
      });
    }
    const res = await askAdminToLink(memberId, 'None of that queue was mine.');
    expect(res.status).toBe(303);
    expect(openItems(memberId)).toHaveLength(1);
  });

  it('is refused to a registrant who has not finished signing up', async () => {
    // Writing to an administrator is a member capability: the surface an
    // administrator answers on is member-only, so a request filed by someone
    // still signing up could never be answered.
    _n += 1;
    const pendingId = `lh-pending-${_n}`;
    insertMember(db, {
      id: pendingId, slug: `lh_pending_${_n}`, login_email: `${pendingId}@example.com`,
      onboarding: 'none',
    });
    const res = await request(createApp())
      .post(`/members/${slugFor(pendingId)}/contact-admin`)
      .set('Cookie', cookieFor(pendingId))
      .type('form')
      .send({ category: 'identity_link_issue', message: 'Let me in.' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toContain('/register/wizard/');
    expect(openItems(pendingId)).toHaveLength(0);
  });
});

describe('member factory historical-person linkage', () => {
  it('insertMember with an unseen historical_person_id auto-creates the historical_persons row', () => {
    _n += 1;
    const memberId = `lh-hp-fact-${_n}`;
    insertMember(db, {
      id: memberId, slug: `lh_hp_fact_${_n}`,
      login_email: `${memberId}@example.com`, historical_person_id: `hp-fact-${_n}`,
    });
    const hp = db.prepare('SELECT person_id FROM historical_persons WHERE person_id = ?')
      .get(`hp-fact-${_n}`) as Record<string, unknown> | undefined;
    expect(hp?.person_id).toBe(`hp-fact-${_n}`);
  });
});

describe('admin review', () => {
  it('approve applies the legacy link with admin-vetted evidence and resolves the item', async () => {
    const memberId = seedRequester();
    insertLegacyMember(db, {
      legacy_member_id: `LM-${memberId}`, legacy_email: `${memberId}@old.example.com`,
      real_name: 'Old Self', display_name: 'Old Self',
    });
    await request(createApp())
      .post(`/members/${slugFor(memberId)}/contact-admin`)
      .set('Cookie', cookieFor(memberId))
      .type('form')
      .send({ category: 'identity_link_issue', message:'These records are mine.' });
    const item = openItems(memberId)[0];

    // The approval previews first and writes on confirm, like every other
    // consequential correction to a person's record.
    const preview = await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/approve`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ target_legacy_member_id: `LM-${memberId}` });
    expect(preview.status).toBe(200);
    expect(preview.text).toContain('Old Self');
    const beforeConfirm = db.prepare('SELECT legacy_member_id FROM members WHERE id = ?').get(memberId) as Record<string, unknown>;
    expect(beforeConfirm.legacy_member_id).toBeNull();

    const res = await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/approve/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ target_legacy_member_id: `LM-${memberId}` });
    expect(res.status).toBe(303);

    const mem = db.prepare('SELECT legacy_member_id FROM members WHERE id = ?').get(memberId) as Record<string, unknown>;
    expect(mem.legacy_member_id).toBe(`LM-${memberId}`);

    const resolved = openItems(memberId)[0];
    expect(resolved.status).toBe('resolved');
    expect(resolved.decision_label).toBe('approved');

    const approveAudits = audits(memberId, 'support.help_request_approved');
    expect(approveAudits).toHaveLength(1);
    expect(JSON.parse(String(approveAudits[0].metadata_json)).evidence_strength).toBe('admin_vetted_evidence');

    const claimAudits = audits(memberId, 'claim.legacy_account');
    expect(claimAudits).toHaveLength(1);
    expect(JSON.parse(String(claimAudits[0].metadata_json)).evidence_strength).toBe('admin_vetted_evidence');
  });

  it('tells the member their records were linked', async () => {
    // Submitting the form promises a reply. This is the one contact category
    // answered by applying a link rather than by writing back, so without this
    // the member is told to expect an answer and never gets one.
    const memberId = seedRequester();
    insertLegacyMember(db, {
      legacy_member_id: `LM-${memberId}`, legacy_email: `${memberId}@old.example.com`,
      real_name: 'Old Self', display_name: 'Old Self',
    });
    await askAdminToLink(memberId, 'These records are mine.');
    const item = openItems(memberId)[0];
    const before = mailTo(memberId).length;

    await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/approve/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ target_legacy_member_id: `LM-${memberId}` });

    const sent = mailTo(memberId).slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toContain('your records are now linked');
  });

  it('tells the member a refused request was refused, and why', async () => {
    // A refusal the member cannot see the reason for leaves them with no way to
    // answer it. The administrator's reason travels, the way the ordinary
    // contact-request resolution reply already carries its note.
    const memberId = seedRequester();
    await askAdminToLink(memberId, 'I think these are mine.');
    const item = openItems(memberId)[0];
    const before = mailTo(memberId).length;

    await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/reject`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ reason: 'The competition record names a different player.' });

    const sent = mailTo(memberId).slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toContain('no link was applied');
    expect(String(sent[0].body_text)).toContain('names a different player');
    // The member's own words stay out of the reply, matching the contact-request
    // resolution email, which never echoes the request back.
    expect(String(sent[0].body_text)).not.toContain('I think these are mine');
  });

  // The audit ledger is append-only and exempt from the PII purge, and resolving
  // overwrites the work-queue row that held the purgeable copy of what the member
  // wrote. Anything member-authored recorded here would outlive that member's own
  // erasure, and it renders on the audit page and in its exports.
  it.each([
    ['approve', 'support.help_request_approved'],
    ['reject',  'support.help_request_rejected'],
  ])('%s records no part of the member-authored payload in the audit ledger', async (action, actionType) => {
    const memberId = seedRequester();
    insertLegacyMember(db, {
      legacy_member_id: `LM-${memberId}`, legacy_email: `${memberId}@old.example.com`,
      real_name: 'Old Self', display_name: 'Old Self',
    });
    const statement =
      'My childhood mailbox private.mailbox@example.com was mine alone, ask Vouching Person.';
    await askAdminToLink(memberId, statement);
    const item = openItems(memberId)[0];

    const res = action === 'approve'
      ? await request(createApp())
          .post(`/admin/work-queue/${item.id}/link-help/approve/confirm`)
          .set('Cookie', adminCookie()).type('form')
          .send({ target_legacy_member_id: `LM-${memberId}` })
      : await request(createApp())
          .post(`/admin/work-queue/${item.id}/link-help/reject`)
          .set('Cookie', adminCookie()).type('form')
          .send({ reason: 'No matching records found.' });
    expect(res.status).toBe(303);

    const rows = audits(memberId, actionType);
    expect(rows).toHaveLength(1);
    const recorded = `${String(rows[0].metadata_json)} ${String(rows[0].reason_text ?? '')}`;
    for (const secret of [statement, 'private.mailbox@example.com', 'Vouching Person']) {
      expect(recorded).not.toContain(secret);
    }
    // The decision itself is still reconstructable from the row.
    expect(JSON.parse(String(rows[0].metadata_json)).work_queue_item_id).toBe(item.id);
  });

  // Defect caught: the administrator is told the member was emailed the answer
  // when the member's address bounces and nothing was queued, or an answer
  // that was queued goes unreported.
  it.each([
    ['approve', 'bounced', 'quiet', 0],
    ['approve', 'ok', 'notified', 1],
    ['reject', 'bounced', 'quiet', 0],
    ['reject', 'ok', 'notified', 1],
  ] as const)('%s with the member\'s address %s reports the decision as %s', async (action, mailbox, reported, sent) => {
    const memberId = seedRequester();
    insertLegacyMember(db, {
      legacy_member_id: `LM-${memberId}`, legacy_email: `${memberId}@old.example.com`,
      real_name: 'Old Self', display_name: 'Old Self',
    });
    await askAdminToLink(memberId, 'These records are mine.');
    db.prepare('UPDATE members SET email_status = ? WHERE id = ?').run(mailbox, memberId);
    const item = openItems(memberId)[0];
    const before = mailTo(memberId).length;

    const res = await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/${action === 'approve' ? 'approve/confirm' : 'reject'}`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(action === 'approve'
        ? { target_legacy_member_id: `LM-${memberId}` }
        : { reason: 'No matching records found.' });
    expect(res.status).toBe(303);
    expect(openItems(memberId)[0].status).toBe('resolved');
    expect(mailTo(memberId).length - before).toBe(sent);
    expect(flashValueOf(res)).toBe(`work_queue_resolved:${reported}`);
  });

  it('approve with an unknown target leaves the item open and surfaces the error', async () => {
    const memberId = seedRequester();
    await request(createApp())
      .post(`/members/${slugFor(memberId)}/contact-admin`)
      .set('Cookie', cookieFor(memberId))
      .type('form')
      .send({ category: 'identity_link_issue', message:'Mine.' });
    const item = openItems(memberId)[0];

    const res = await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/approve`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ target_legacy_member_id: 'LM-does-not-exist' });
    expect(res.status).toBe(422);
    expect(openItems(memberId)[0].status).toBe('open');
  });

  it('approve links a historical-person record; admin vetting bypasses the surname gate', async () => {
    const memberId = seedRequester();
    // The requester's surname does not match the record: a self-serve claim
    // would be blocked by the surname gate, and the admin path is the designed
    // recovery, so the fixture exercises exactly that mismatch.
    const personId = insertHistoricalPerson(db, {
      person_id: `hp-${memberId}`, person_name: 'Different Surname', hof_member: 1,
    });
    await request(createApp())
      .post(`/members/${slugFor(memberId)}/contact-admin`)
      .set('Cookie', cookieFor(memberId))
      .type('form')
      .send({ category: 'identity_link_issue', message:'The competition record is mine.' });
    const item = openItems(memberId)[0];

    const preview = await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/approve`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ target_historical_person_id: personId });
    expect(preview.status).toBe(200);
    // The name on the record is the thing a mistyped id gets wrong, so the
    // confirmation says it before the link is applied.
    expect(preview.text).toContain('Different Surname');

    const res = await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/approve/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ target_historical_person_id: personId });
    expect(res.status).toBe(303);

    const mem = db.prepare('SELECT historical_person_id FROM members WHERE id = ?').get(memberId) as Record<string, unknown>;
    expect(mem.historical_person_id).toBe(personId);

    const resolved = openItems(memberId)[0];
    expect(resolved.status).toBe('resolved');
    expect(resolved.decision_label).toBe('approved');

    const approveAudits = audits(memberId, 'support.help_request_approved');
    expect(approveAudits).toHaveLength(1);
    const metadata = JSON.parse(String(approveAudits[0].metadata_json)) as Record<string, unknown>;
    expect(metadata.historical_person_id).toBe(personId);
    expect(metadata.evidence_strength).toBe('admin_vetted_evidence');
  });

  it('approve requires exactly one target: both or neither is a 422 and the item stays open', async () => {
    const memberId = seedRequester();
    await request(createApp())
      .post(`/members/${slugFor(memberId)}/contact-admin`)
      .set('Cookie', cookieFor(memberId))
      .type('form')
      .send({ category: 'identity_link_issue', message:'Mine.' });
    const item = openItems(memberId)[0];

    const neither = await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/approve`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({});
    expect(neither.status).toBe(422);
    // The refusal draws the item again with the approve form's pickers, the way forward.
    expect(neither.text).toContain('name="pick" value="open:account"');

    const both = await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/approve`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ target_legacy_member_id: 'LM-x', target_historical_person_id: 'hp-x' });
    expect(both.status).toBe(422);
    expect(both.text).toContain('name="pick" value="open:record"');

    expect(openItems(memberId)[0].status).toBe('open');
  });

  it('approve of a historical person already claimed by another member leaves the item open', async () => {
    const memberId = seedRequester();
    const personId = insertHistoricalPerson(db, {
      person_id: `hp-held-${memberId}`, person_name: 'Held Record',
    });
    _n += 1;
    insertMember(db, {
      id: `lh-holder-${_n}`, slug: `lh_holder_${_n}`,
      login_email: `lh-holder-${_n}@example.com`, historical_person_id: personId,
    });

    await request(createApp())
      .post(`/members/${slugFor(memberId)}/contact-admin`)
      .set('Cookie', cookieFor(memberId))
      .type('form')
      .send({ category: 'identity_link_issue', message:'That record is mine.' });
    const item = openItems(memberId)[0];

    const res = await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/approve`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ target_historical_person_id: personId });
    expect(res.status).toBe(422);
    expect(openItems(memberId)[0].status).toBe('open');
    const mem = db.prepare('SELECT historical_person_id FROM members WHERE id = ?').get(memberId) as Record<string, unknown>;
    expect(mem.historical_person_id).toBeNull();
  });

  it('reject requires a reason, resolves the item, and writes the rejected audit event', async () => {
    const memberId = seedRequester();
    await request(createApp())
      .post(`/members/${slugFor(memberId)}/contact-admin`)
      .set('Cookie', cookieFor(memberId))
      .type('form')
      .send({ category: 'identity_link_issue', message:'Mine too.' });
    const item = openItems(memberId)[0];

    const missingReason = await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/reject`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ reason: '' });
    expect(missingReason.status).toBe(422);

    const res = await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/reject`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ reason: 'No matching records found.' });
    expect(res.status).toBe(303);

    expect(openItems(memberId)[0].status).toBe('resolved');
    expect(openItems(memberId)[0].decision_label).toBe('rejected');
    expect(audits(memberId, 'support.help_request_rejected')).toHaveLength(1);
  });

  it('the work-queue page renders the structured payload and the approve/reject forms', async () => {
    const memberId = seedRequester();
    await request(createApp())
      .post(`/members/${slugFor(memberId)}/contact-admin`)
      .set('Cookie', cookieFor(memberId))
      .type('form')
      .send({ category: 'identity_link_issue', message: 'Render me.' });

    const res = await itemPageOf(memberId).set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    // The type's label titles the page, re-cased as a heading.
    expect(res.text.toLowerCase()).toContain('member link help request');
    expect(res.text).toContain('Render me.');
    expect(res.text).toContain('/link-help/approve');
    expect(res.text).toContain('/link-help/reject');
  });

  // The card asks an administrator to name a legacy account id or a competition
  // record id. The candidate machinery behind the member's own claim wizard
  // already knows what their anchors and their name reach, so the card that asks
  // the question carries the answer rather than sending them off the page.
  it('shows what the platform can already see for the member, with the ids the form takes', async () => {
    const memberId = seedRequester('Candidate Person');
    insertLegacyMember(db, {
      legacy_member_id: `LM-cand-${memberId}`,
      legacy_email: `${memberId}@example.com`,
      real_name: 'Candidate Person', display_name: 'Candidate Person',
      birth_date: '1988-02-29',
    });
    insertHistoricalPerson(db, {
      person_id: `hp-cand-${memberId}`, person_name: 'Candidate Person',
    });
    await askAdminToLink(memberId, 'Please find my old records.');

    const res = await itemPageOf(memberId).set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain(`LM-cand-${memberId}`);
    expect(res.text).toContain('Found through their sign-in address');
    expect(res.text).toContain('1988-02-29');
    expect(res.text).toContain(`hp-cand-${memberId}`);
    // And where none of it is enough, the approve form's own search over the
    // unclaimed accounts and the historical records.
    expect(res.text).toContain('name="pick" value="open:account"');
    expect(res.text).toContain('name="pick" value="open:record"');
  });

  // Defect caught: an old account another member already holds vanishes from
  // the card, so an administrator approving a link cannot see the conflict or
  // who is on the other side of it.
  it('shows an old account held by another member as a conflict naming its holder', async () => {
    const memberId = seedRequester('Held Conflict');
    const holderId = insertMember(db, { real_name: 'Other Holder', display_name: 'Other Holder' });
    insertLegacyMember(db, {
      legacy_member_id: `LM-held-${memberId}`,
      legacy_email: `${memberId}@example.com`,
      real_name: 'Held Conflict',
      claimed_by_member_id: holderId, claimed_at: '2026-01-01T00:00:00.000Z',
    });
    await askAdminToLink(memberId, 'Someone else has my old account.');

    const res = await itemPageOf(memberId).set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain(`LM-held-${memberId}`);
    expect(res.text).toContain('Held by another member: Other Holder');
  });

  it('says plainly when nothing on file reaches a record for the member', async () => {
    const memberId = seedRequester('Nobody Findable');
    await askAdminToLink(memberId, 'I am sure I had an account.');

    const res = await itemPageOf(memberId).set('Cookie', adminCookie());
    expect(res.text).toContain('Nothing on file reaches an old account or a competition record');
  });

  it('puts the evidence behind the decision on the card, in words rather than codes', async () => {
    // Without this an administrator adjudicates on what the member typed and
    // nothing else. The ledger is the only place a past attempt survives: the
    // claim may since have been reverted, and a refused one wrote no other row.
    const memberId = seedRequester('Rex Refused');
    // A refused attempt the member made while still signing up. Seeded on the
    // ledger rather than replayed through the claim route, because that route
    // closes the moment onboarding completes and filing a help request needs a
    // member: the two cannot both be true of one live request. What the block
    // promises is to render what the ledger holds, which is what this pins.
    db.prepare('UPDATE members SET birth_date = ? WHERE id = ?').run('1983-06-01', memberId);
    insertLegacyMember(db, { legacy_member_id: 'lm-evidence-refused' });
    db.prepare('UPDATE legacy_members SET birth_date = ? WHERE legacy_member_id = ?')
      .run('1971-12-25', 'lm-evidence-refused');
    insertHistoricalPerson(db, {
      person_id: 'hp-evidence-refused',
      person_name: 'Other Personsson',
      legacy_member_id: 'lm-evidence-refused',
    });
    // The ledger names the record by id only; the card reads its name live.
    insertAuditEntry(db, {
      action_type: 'claim.refused',
      actor_type: 'member',
      actor_member_id: memberId,
      entity_id: memberId,
      metadata: {
        account_id: null,
        record_id: 'hp-evidence-refused',
        refusal: 'surname_mismatch',
        dob_comparison: 'mismatch',
        assessment: 'contradicted',
      },
    });

    await request(createApp())
      .post(`/members/${slugFor(memberId)}/contact-admin`)
      .set('Cookie', cookieFor(memberId))
      .type('form').send({ category: 'identity_link_issue', message: 'Please look at this.' });

    const res = await itemPageOf(memberId).set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Refused: the member&#x27;s evidence no longer made it claimable');
    expect(res.text).toContain('Other Personsson');
    expect(res.text).toContain('Date of birth does not match the record');
    // Both dates stand beside the verdict. An administrator weighing a doubtful
    // claim is asking whether the platform's own comparison can be trusted, and
    // a verdict the platform computed cannot answer that; only the values can.
    expect(res.text).toContain('1983-06-01');
    expect(res.text).toContain('1971-12-25');
    // The outcome is stated, never the raw vocabulary the row stores.
    expect(res.text).not.toContain('no_legacy_account');
    expect(res.text).not.toContain('declared_anchor_only');
  });

  // Defect caught: the line prints a full stop before its colon, or puts the
  // record's name where this page elsewhere names the holder, so an
  // administrator takes the person claimed for the person who holds the record.
  // Or an attempt that names no record prints a stray word where the name goes,
  // or a refusal on the evidence loses its own form.
  it('names the record a refused claim was for, then the reason it was refused', async () => {
    const memberId = seedRequester('Tova Tried');
    insertHistoricalPerson(db, { person_id: `hp-taken-${memberId}`, person_name: 'Ingvild Sorhaug' });
    insertMember(db, {
      real_name: 'Quite Another', display_name: 'Quite Another', historical_person_id: `hp-taken-${memberId}`,
    });
    insertLegacyMember(db, { legacy_member_id: `LM-second-${memberId}`, real_name: 'Second Oldaccount' });
    for (const [recordId, accountId, refusal] of [
      [`hp-taken-${memberId}`, null, 'held_by_other'],
      [null, `LM-second-${memberId}`, 'incompatible_with_held'],
      [null, null, 'held_by_other'],
      [`hp-taken-${memberId}`, null, 'surname_mismatch'],
    ]) {
      insertAuditEntry(db, {
        action_type: 'claim.refused', actor_type: 'member', actor_member_id: memberId, entity_id: memberId,
        metadata: { account_id: accountId, record_id: recordId, refusal },
      });
    }
    await askAdminToLink(memberId, 'Two of my claims were refused.');

    const res = await itemPageOf(memberId).set('Cookie', adminCookie());
    const outcomes = [...res.text.matchAll(/<p class="claim-evidence-outcome">([\s\S]*?)<\/p>/g)]
      .map((m) => m[1]!.replace(/<span[\s\S]*?<\/span>/g, '').trim());
    expect(outcomes.sort()).toEqual([
      'Refused: Held by another member.',
      'Refused: Ingvild Sorhaug. Held by another member.',
      'Refused: Second Oldaccount. The member already holds a different account or record.',
      'Refused: the member&#x27;s evidence no longer made it claimable: Ingvild Sorhaug',
    ]);
  });

  it('says so plainly when a member has attempted no claim at all', async () => {
    const memberId = seedRequester();
    await request(createApp())
      .post(`/members/${slugFor(memberId)}/contact-admin`)
      .set('Cookie', cookieFor(memberId))
      .type('form').send({ category: 'identity_link_issue', message: 'Nothing tried yet.' });

    const res = await itemPageOf(memberId).set('Cookie', adminCookie());
    expect(res.text).toContain('has not attempted a claim');
  });

  // Defect caught: an administrator comparing a member with an old account sees
  // that account's birth date but not the member's, unless a claim had failed.
  it('shows the member own birth date with no claim attempted, and nothing where none is on file', async () => {
    const memberId = seedRequester();
    db.prepare('UPDATE members SET birth_date = ? WHERE id = ?').run('1983-06-01', memberId);
    await askAdminToLink(memberId, 'Nothing tried yet.');
    const shown = await itemPageOf(memberId).set('Cookie', adminCookie());
    expect(shown.text).toContain('has not attempted a claim');
    expect(shown.text.match(/Date of birth on this account: <strong>1983-06-01<\/strong>/g)).toHaveLength(1);

    db.prepare('UPDATE members SET birth_date = NULL WHERE id = ?').run(memberId);
    const blank = await itemPageOf(memberId).set('Cookie', adminCookie());
    expect(blank.text).toContain('has not attempted a claim');
    expect(blank.text).not.toContain('Date of birth on this account');
  });
});

/**
 * Separation of duties on the admin review actions.
 *
 * Any authenticated member can file a help request, including one who holds the
 * admin role. Without these guards an administrator files their own request and
 * then approves it, and because the approve path links with admin-vetted
 * evidence (which skips the surname gate by design) nothing at all stands
 * between that member and an unclaimed record. The dispute action is the other
 * half: taking the member to strip from the request body, bound to nothing but
 * the existence of an open dispute, would let one request revert the claim of a
 * member with no relationship to the dispute.
 */
describe('admin review: separation of duties', () => {
  it('refuses an approval by the administrator who filed the request, leaving the item open', async () => {
    await request(createApp())
      .post(`/members/${slugFor('admin-lh')}/contact-admin`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ category: 'identity_link_issue', message:'I am the admin and these are mine.' });
    const item = openItems('admin-lh')[0];
    const personId = insertHistoricalPerson(db, {
      person_id: 'hp-self-approve', person_name: 'Somebody Else', hof_member: 1,
    });

    const res = await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/approve`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ target_historical_person_id: personId });

    expect(res.status).toBe(422);
    expect(openItems('admin-lh')[0].status).toBe('open');
    const self = db.prepare('SELECT historical_person_id FROM members WHERE id = ?').get('admin-lh') as Record<string, unknown>;
    expect(self.historical_person_id).toBeNull();
    expect(audits('admin-lh', 'support.help_request_approved')).toHaveLength(0);
  });

  it('refuses a dispute revert driven by the administrator who raised the dispute', async () => {
    // A second admin, so the first one's own item is the only thing under test.
    // Their surname matches the contested record, so the dispute they file names
    // it: without that the request is refused for naming an unrecorded record
    // and the separation-of-duties guard is never reached.
    insertMember(db, {
      id: 'admin-lh2', slug: 'admin_lh2', login_email: 'admin-lh2@example.com', is_admin: 1,
      real_name: 'Rival Name', display_name: 'Rival Name',
    });
    const holderId = seedRequester();
    const personId = insertHistoricalPerson(db, {
      person_id: 'hp-self-dispute', person_name: 'Contested Name', hof_member: 1,
    });
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(personId, holderId);

    await request(createApp())
      .post(`/members/${slugFor('admin-lh2')}/contact-admin`)
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: 'admin-lh2', role: 'admin' })}`)
      .type('form')
      .send({ category: 'identity_link_issue', message:'That record is mine, not theirs.' });
    const item = openItems('admin-lh2')[0];

    const res = await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/dispute-revert/confirm`)
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: 'admin-lh2', role: 'admin' })}`)
      .type('form')
      .send({ target_historical_person_id: personId, reason: 'Upholding my own dispute.' });

    expect(res.status).toBe(422);
    const holder = db.prepare('SELECT historical_person_id FROM members WHERE id = ?').get(holderId) as Record<string, unknown>;
    expect(holder.historical_person_id).toBe(personId);
    expect(audits(holderId, 'claim.revert_applied')).toHaveLength(0);
  });

  it('reverts the member who actually holds the disputed record, named by the record not by the caller', async () => {
    const holderId = seedRequester();
    // Same surname as the held record, which is what puts that record on the
    // requester's conflict card and therefore into the dispute they file.
    const requesterId = seedRequester('Other Record');
    const personId = insertHistoricalPerson(db, {
      person_id: 'hp-derived-holder', person_name: 'Held Record', hof_member: 1,
    });
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(personId, holderId);

    await request(createApp())
      .post(`/members/${slugFor(requesterId)}/contact-admin`)
      .set('Cookie', cookieFor(requesterId))
      .type('form')
      .send({ category: 'identity_link_issue', message:'Someone else holds my record.' });
    const item = openItems(requesterId)[0];

    const res = await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/dispute-revert/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ target_historical_person_id: personId, reason: 'Evidence favours the requester.' });

    expect(res.status).toBe(303);
    const holder = db.prepare('SELECT historical_person_id FROM members WHERE id = ?').get(holderId) as Record<string, unknown>;
    expect(holder.historical_person_id).toBeNull();
    expect(audits(holderId, 'claim.revert_applied')).toHaveLength(1);
    // The requester is not linked by the revert; approving the item is the
    // separate second step, so their own record must be untouched here.
    const requester = db.prepare('SELECT historical_person_id FROM members WHERE id = ?').get(requesterId) as Record<string, unknown>;
    expect(requester.historical_person_id).toBeNull();
  });

  // Defect caught: once a deceased member's contact details are cleared, a
  // record they wrongly held can never be given to the person it is about; or
  // the same act reaches an account that was erased in full.
  it('upholds a dispute against a deceased holder whose contact details are cleared, not against an erased one', async () => {
    const { memberService } = await import('../../src/services/memberService');
    const revertAgainst = async (holderId: string, name: string) => {
      const personId = insertHistoricalPerson(db, { person_id: `hp-${holderId}`, person_name: name });
      db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(personId, holderId);
      const requesterId = seedRequester(name);
      await askAdminToLink(requesterId, 'Someone else holds my record.');
      return { personId, itemId: String(openItems(requesterId)[0].id) };
    };
    const confirm = ({ personId, itemId }: { personId: string; itemId: string }) => request(createApp())
      .post(`/admin/work-queue/${itemId}/link-help/dispute-revert/confirm`)
      .set('Cookie', adminCookie()).type('form')
      .send({ target_historical_person_id: personId, reason: 'Evidence favours the requester.' });
    const heldBy = (id: string) => (db.prepare('SELECT historical_person_id AS held FROM members WHERE id = ?')
      .get(id) as { held: string | null }).held;

    const cleared = seedRequester('Cleared Holderson');
    const clearedDispute = await revertAgainst(cleared, 'Cleared Holderson');
    db.prepare("UPDATE members SET is_deceased = 1, deceased_at = '2025-01-01T00:00:00.000Z' WHERE id = ?").run(cleared);
    expect(await memberService.scrubDeceasedMemberPII(cleared)).toMatchObject({ status: 'scrubbed' });
    expect((await confirm(clearedDispute)).status).toBe(303);
    expect(heldBy(cleared)).toBeNull();
    expect(audits(cleared, 'claim.revert_applied')).toHaveLength(1);

    const erased = seedRequester('Erased Holderson');
    const erasedDispute = await revertAgainst(erased, 'Erased Holderson');
    // An honoree's record outlives their account, so the dispute still finds them.
    db.prepare('UPDATE members SET is_hof = 1 WHERE id = ?').run(erased);
    insertErasureLog(db, erased, { erasure_kind: 'account_pii_purge' });
    expect((await confirm(erasedDispute)).status).toBe(404);
    expect(heldBy(erased)).toBe(erasedDispute.personId);
    expect(audits(erased, 'claim.revert_applied')).toEqual([]);
  });

  // A revert settles nothing and answers nobody: the requester's own link is
  // still undecided, so the item stays open and no mail goes out. The page has
  // to say that rather than reporting a resolution and an email reply, which is
  // what it did while the revert borrowed the ordinary resolve message.
  it('tells the administrator the request is still open, and claims no email', async () => {
    const holderId = seedRequester();
    const requesterId = seedRequester('Still Open Record');
    const personId = insertHistoricalPerson(db, {
      person_id: 'hp-banner-truth', person_name: 'Still Open Record', hof_member: 1,
    });
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(personId, holderId);

    await request(createApp())
      .post(`/members/${slugFor(requesterId)}/contact-admin`)
      .set('Cookie', cookieFor(requesterId))
      .type('form')
      .send({ category: 'identity_link_issue', message: 'Someone else holds my record.' });
    const item = openItems(requesterId)[0];

    const res = await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/dispute-revert/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ target_historical_person_id: personId, reason: 'Evidence favours the requester.' });
    expect(res.status).toBe(303);
    // The request is still open, so the revert returns to its page, where the
    // approve and reject actions are.
    expect(res.headers.location).toBe(`/admin/work-queue/${String(item.id)}`);

    const flash = res.headers['set-cookie']!.toString().split(';')[0]!;
    const landing = await request(createApp())
      .get(res.headers.location!)
      .set('Cookie', `${adminCookie()}; ${flash}`);

    expect(landing.status).toBe(200);
    expect(landing.text).toContain('Claim reverted.');
    expect(landing.text).toContain('still needs you to approve or reject the link');
    expect(landing.text).not.toContain('email reply dispatched');
    expect(landing.text).not.toContain('Item resolved');

    // And the item really is still open, which is what the banner promises.
    expect(openItems(requesterId).map((i) => i.id)).toContain(item.id);
  });

  it('cannot reach an unrelated member: a holder-id body field is inert', async () => {
    const bystanderId = seedRequester();
    const requesterId = seedRequester();
    const personId = insertHistoricalPerson(db, {
      person_id: 'hp-bystander', person_name: 'Bystander Record', hof_member: 1,
    });
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(personId, bystanderId);

    await request(createApp())
      .post(`/members/${slugFor(requesterId)}/contact-admin`)
      .set('Cookie', cookieFor(requesterId))
      .type('form')
      .send({ category: 'identity_link_issue', message:'Dispute.' });
    const item = openItems(requesterId)[0];

    // A payload naming an arbitrary member whose claim to strip.
    const res = await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/dispute-revert/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ holder_member_id: bystanderId, reason: 'Naming the victim directly.' });

    expect(res.status).toBe(422);
    const bystander = db.prepare('SELECT historical_person_id FROM members WHERE id = ?').get(bystanderId) as Record<string, unknown>;
    expect(bystander.historical_person_id).toBe(personId);
    expect(audits(bystanderId, 'claim.revert_applied')).toHaveLength(0);
  });

  // The record must be one the dispute named, which means it was held when the
  // dispute was filed. Losing its holder afterwards is the case this covers: the
  // revert reports there is nothing to undo and leaves the request open, rather
  // than reaching for whoever else the platform could find.
  it('reports nothing to revert when the disputed record has since been unheld', async () => {
    const holderId = seedRequester('Vacated Record');
    const requesterId = seedRequester('Claimant Record');
    const personId = insertHistoricalPerson(db, {
      person_id: 'hp-unheld', person_name: 'Vacated Record', hof_member: 1,
    });
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(personId, holderId);

    await request(createApp())
      .post(`/members/${slugFor(requesterId)}/contact-admin`)
      .set('Cookie', cookieFor(requesterId))
      .type('form')
      .send({ category: 'identity_link_issue', message:'Dispute.' });
    const item = openItems(requesterId)[0];
    // The holder walks away from the record before an administrator gets to it.
    db.prepare('UPDATE members SET historical_person_id = NULL WHERE id = ?').run(holderId);

    const res = await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/dispute-revert/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ target_historical_person_id: personId, reason: 'Nobody holds it now.' });

    // Nothing needed reverting and nothing was refused, so the queue says so in
    // the informational tone rather than drawing an error page.
    expect(res.status).toBe(303);
    const shown = await request(createApp())
      .get(res.headers.location as string)
      .set('Cookie', [adminCookie(), flashCookieOf(res)].filter(Boolean).join('; '));
    expect(shown.text).toContain(
      '<p class="form-notice" role="status">Nobody currently holds that record, so there is no claim to revert.</p>',
    );
    expect(openItems(requesterId)[0].status).toBe('open');
    // No forensic pair is written for a revert that did not happen.
    expect(audits(holderId, 'claim.dispute_opened')).toHaveLength(0);
    expect(audits(holderId, 'claim.revert_applied')).toHaveLength(0);
  });

  // The registration card shows at most five conflicting records so a common
  // surname cannot flood it. A filed dispute records the whole set, because that
  // set is what bounds the later revert: capping it would scan legacy accounts
  // first and leave every competition record out, refusing a revert on a record
  // genuinely in conflict.
  it('records every conflicting record on a dispute, past the number the card shows', async () => {
    const surname = 'Crowded';
    for (let i = 0; i < 6; i += 1) {
      const holder = seedRequester(`Legacy${i} ${surname}`);
      const legacyId = `LM-crowded-${i}`;
      insertLegacyMember(db, {
        legacy_member_id: legacyId, legacy_email: `crowded${i}@old.example.com`,
        real_name: `Legacy${i} ${surname}`, display_name: `Legacy${i} ${surname}`,
      });
      db.prepare(`UPDATE legacy_members
                  SET claimed_by_member_id = ?, claimed_at = '2026-01-01T00:00:00.000Z'
                  WHERE legacy_member_id = ?`).run(holder, legacyId);
      db.prepare('UPDATE members SET legacy_member_id = ? WHERE id = ?').run(legacyId, holder);
    }
    const hpHolder = seedRequester(`Person ${surname}`);
    const personId = insertHistoricalPerson(db, {
      person_id: 'hp-crowded', person_name: `Person ${surname}`, hof_member: 1,
    });
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(personId, hpHolder);

    const requesterId = seedRequester(`Rival ${surname}`);
    await request(createApp())
      .post(`/members/${slugFor(requesterId)}/contact-admin`)
      .set('Cookie', cookieFor(requesterId))
      .type('form')
      .send({ category: 'identity_link_issue', message:'One of those is mine.' });

    const payload = JSON.parse(String(openItems(requesterId)[0].reason_text)) as Record<string, unknown>;
    expect((payload.disputed_legacy_member_ids as string[]).length).toBeGreaterThan(5);
    expect(payload.disputed_historical_person_ids).toContain(personId);
  });

  // The revert accepts only a record the dispute named, and those ids live in
  // the stored payload. If the card does not show them the administrator has no
  // way to learn an id the action will accept, and the control cannot be used.
  it('shows the administrator the records the dispute named, so the revert can be used', async () => {
    const holderId = seedRequester('Listed Record');
    const requesterId = seedRequester('Rival Record');
    const personId = insertHistoricalPerson(db, {
      person_id: 'hp-listed', person_name: 'Listed Record', hof_member: 1,
    });
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(personId, holderId);

    await request(createApp())
      .post(`/members/${slugFor(requesterId)}/contact-admin`)
      .set('Cookie', cookieFor(requesterId))
      .type('form')
      .send({ category: 'identity_link_issue', message:'That record is mine.' });

    const res = await itemPageOf(requesterId).set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain(personId);
    // Defect caught: the card names the disputed record but not who holds it,
    // or the revert offers no way to choose it.
    expect(res.text).toContain('held by Listed Record');
    expect(res.text).toContain(`name="disputed_record" value="record:${personId}"`);
  });

  // A re-filed request collapses onto the row the member already has, so that
  // row must take the newer payload. Otherwise a member who first asks for help
  // and then disputes a record is left holding an item that is not a dispute,
  // and the revert refuses it forever.
  it('a request re-filed as a dispute becomes one, and the named record is revertible', async () => {
    const holderId = seedRequester('Second Thoughts');
    const requesterId = seedRequester('Rival Thoughts');
    const personId = insertHistoricalPerson(db, {
      person_id: 'hp-resubmit', person_name: 'Second Thoughts', hof_member: 1,
    });
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(personId, holderId);

    await request(createApp())
      .post(`/members/${slugFor(requesterId)}/contact-admin`)
      .set('Cookie', cookieFor(requesterId))
      .type('form')
      .send({ category: 'identity_link_issue', message:'Please help me link my records.' });
    await request(createApp())
      .post(`/members/${slugFor(requesterId)}/contact-admin`)
      .set('Cookie', cookieFor(requesterId))
      .type('form')
      .send({ category: 'identity_link_issue', message:'On reflection, that record is mine.' });

    const items = openItems(requesterId);
    expect(items).toHaveLength(1);
    const payload = JSON.parse(String(items[0].reason_text)) as Record<string, unknown>;
    expect(payload.is_dispute).toBe(true);
    expect(payload.disputed_historical_person_ids).toContain(personId);

    const res = await request(createApp())
      .post(`/admin/work-queue/${items[0].id}/link-help/dispute-revert/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ target_historical_person_id: personId, reason: 'Dispute upheld.' });
    expect(res.status).toBe(303);
    const holder = db.prepare('SELECT historical_person_id FROM members WHERE id = ?')
      .get(holderId) as Record<string, unknown>;
    expect(holder.historical_person_id).toBeNull();
  });

  // A member can legitimately hold a legacy account and a separate historical
  // record. When only the historical record is disputed, upholding the dispute
  // must actually clear that record: leaving it on the member while stripping
  // something else undoes nothing the dispute was about.
  it('clears the disputed historical record even when the holder also holds an unrelated legacy account', async () => {
    const holderId = seedRequester('Double Holder');
    const requesterId = seedRequester('Rival Holder');
    insertLegacyMember(db, {
      legacy_member_id: 'LM-double', legacy_email: 'double@old.example.com',
      real_name: 'Unrelated Alias', display_name: 'Unrelated Alias',
    });
    const personId = insertHistoricalPerson(db, {
      person_id: 'hp-double', person_name: 'Double Holder', hof_member: 1,
    });
    db.prepare('UPDATE members SET legacy_member_id = ?, historical_person_id = ? WHERE id = ?')
      .run('LM-double', personId, holderId);
    db.prepare(`UPDATE legacy_members
                SET claimed_by_member_id = ?, claimed_at = '2026-01-01T00:00:00.000Z'
                WHERE legacy_member_id = ?`)
      .run(holderId, 'LM-double');

    await request(createApp())
      .post(`/members/${slugFor(requesterId)}/contact-admin`)
      .set('Cookie', cookieFor(requesterId))
      .type('form')
      .send({ category: 'identity_link_issue', message:'That record is mine.' });
    const item = openItems(requesterId)[0];

    const res = await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/dispute-revert/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ target_historical_person_id: personId, reason: 'Impersonation upheld.' });

    expect(res.status).toBe(303);
    const holder = db.prepare('SELECT historical_person_id FROM members WHERE id = ?')
      .get(holderId) as Record<string, unknown>;
    expect(holder.historical_person_id).toBeNull();
    expect(audits(holderId, 'claim.revert_applied')).toHaveLength(1);
  });

  // The confirm page is the admin's only look at what a revert removes before
  // it applies, so it must list everything, change nothing, and carry the
  // admin's reason through to the confirmation.
  it('previews a revert without applying it, listing the honor it removes, and applies it once on confirm', async () => {
    const holderId = seedRequester('Honor Holder');
    const requesterId = seedRequester('Rival Holder');
    const personId = insertHistoricalPerson(db, {
      person_id: 'hp-honor-preview', person_name: 'Honor Holder', hof_member: 1, country: 'New Zealand',
    });
    // A real claim, so the claim records the one field it filled: the country.
    db.prepare('UPDATE members SET city = NULL, country = NULL, region = NULL WHERE id = ?').run(holderId);
    const { identityAccessService } = await import('../../src/services/identityAccessService');
    identityAccessService.claimHistoricalPerson(holderId, personId);
    await request(createApp())
      .post(`/members/${slugFor(requesterId)}/contact-admin`)
      .set('Cookie', cookieFor(requesterId))
      .type('form')
      .send({ category: 'identity_link_issue', message: 'That record is mine.' });
    const item = openItems(requesterId)[0];
    // The item's revert form names the record by the choice it offers; the
    // confirm page carries it forward as the record's own id.
    const form = { target_historical_person_id: personId, reason: 'Upheld after review.' };

    const preview = await request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/dispute-revert`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ disputed_record: `record:${personId}`, reason: form.reason });
    expect(preview.status).toBe(200);
    expect(preview.text).toContain('Their Hall of Fame membership and induction year, which came from this claim');
    expect(preview.text).not.toContain('Big Add Posse membership');
    // Exactly the field the claim filled, and none the member holds otherwise.
    expect(preview.text).toContain('These details the claim filled in: Country</li>');
    expect(preview.text).toContain('value="Upheld after review."');
    const untouched = db.prepare('SELECT historical_person_id, is_hof FROM members WHERE id = ?')
      .get(holderId) as Record<string, unknown>;
    expect(untouched).toEqual({ historical_person_id: personId, is_hof: 1 });
    expect(audits(holderId, 'claim.revert_applied')).toHaveLength(0);

    const confirm = () => request(createApp())
      .post(`/admin/work-queue/${item.id}/link-help/dispute-revert/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(form);
    expect((await confirm()).status).toBe(303);
    expect((await confirm()).status).toBe(303);
    const after = db.prepare('SELECT historical_person_id, is_hof FROM members WHERE id = ?')
      .get(holderId) as Record<string, unknown>;
    expect(after).toEqual({ historical_person_id: null, is_hof: 0 });
    expect(audits(holderId, 'claim.revert_applied')).toHaveLength(1);
  });

  // An admin confirming the revert of an old account must see whose account it
  // is, not only an identifier they cannot check against anything on the page.
  it('names a disputed old account by its name on the confirm page', async () => {
    const holderId = seedRequester('Account Holder');
    const requesterId = seedRequester('Account Rival');
    const accountId = 'LM-named-dispute';
    insertLegacyMember(db, {
      legacy_member_id: accountId, real_name: 'Named Old Account',
      claimed_by_member_id: holderId, claimed_at: '2026-01-01T00:00:00.000Z',
    });
    db.prepare('UPDATE members SET legacy_member_id = ? WHERE id = ?').run(accountId, holderId);
    const itemId = insertWorkQueueItem(db, {
      entity_id: requesterId, created_by: requesterId,
      reason_text: JSON.stringify({
        statement: 'That old account was mine.', is_dispute: true,
        disputed_legacy_member_ids: [accountId], disputed_historical_person_ids: [],
        disputed_record_holders: { [accountId]: holderId },
      }),
    });

    const preview = await request(createApp())
      .post(`/admin/work-queue/${itemId}/link-help/dispute-revert`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ disputed_record: `account:${accountId}`, reason: 'Upheld after review.' });
    expect(preview.status).toBe(200);
    expect(preview.text).toMatch(/<p class="m-0 fw-600">Named Old Account<\/p>\s*<p[^>]*>LM-named-dispute<\/p>/);
  });

  // Defect caught: the administrator upholds a dispute over an old account and
  // is told the claim was reverted, but the member found to have claimed as
  // somebody else goes on being shown to the public as that Hall of Famer.
  it('upholding a dispute over an old account also takes the competition record the member claimed separately', async () => {
    const { identityAccessService } = await import('../../src/services/identityAccessService');
    const claimBoth = (memberId: string, name: string, accountId: string, personId: string, year: number) => {
      insertLegacyMember(db, { legacy_member_id: accountId, real_name: `Old ${name}`, bio: 'old account bio' });
      // Nothing links the record to the account, so each is its own claim.
      insertHistoricalPerson(db, {
        person_id: personId, person_name: `Record ${name}`, hof_member: 1, hof_induction_year: year,
      });
      identityAccessService.claimLegacyAccount(memberId, accountId);
      identityAccessService.claimHistoricalPerson(memberId, personId);
    };
    const identityOf = (memberId: string) => db.prepare(`
      SELECT m.legacy_member_id, m.historical_person_id, m.is_hof, m.hof_inducted_year, t.tier_status
        FROM members m JOIN member_tier_current t ON t.member_id = m.id
       WHERE m.id = ?`).get(memberId) as Record<string, unknown>;
    const accountHolder = (accountId: string) => (db.prepare(
      'SELECT claimed_by_member_id FROM legacy_members WHERE legacy_member_id = ?',
    ).get(accountId) as { claimed_by_member_id: string | null }).claimed_by_member_id;
    const visit = (path: string) => request(createApp()).get(path);

    const holderId = seedRequester('Twofold Wexcombe');
    claimBoth(holderId, 'Wexcombe', 'LM-twofold', 'hp-twofold', 1997);
    // Another member in the same position, whom the dispute also reaches by
    // surname but the administrator does not name.
    const bystanderId = seedRequester('Bystander Wexcombe');
    claimBoth(bystanderId, 'Wexcombe', 'LM-neighbour', 'hp-neighbour', 1998);

    const requesterId = seedRequester('Rival Wexcombe');
    await askAdminToLink(requesterId, 'That old account was mine.');
    const itemId = String(openItems(requesterId)[0].id);
    expect((await itemPageOf(requesterId).set('Cookie', adminCookie())).text)
      .toContain('name="disputed_record" value="account:LM-twofold"');

    const held = {
      legacy_member_id: 'LM-twofold', historical_person_id: 'hp-twofold',
      is_hof: 1, hof_inducted_year: 1997, tier_status: 'tier2',
    };
    expect(identityOf(holderId)).toEqual(held);
    expect((await visit(`/members/${slugFor(holderId)}`)).text).toContain('(1997)');
    expect((await visit('/history/hp-twofold')).headers.location).toBe(`/members/${slugFor(holderId)}`);

    // The confirm page must own up to the record before the administrator agrees.
    const preview = await request(createApp())
      .post(`/admin/work-queue/${itemId}/link-help/dispute-revert`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ disputed_record: 'account:LM-twofold', reason: 'Upheld after review.' });
    expect(preview.status).toBe(200);
    expect(preview.text).toContain('Record Wexcombe');
    expect(identityOf(holderId)).toEqual(held);

    const confirm = () => request(createApp())
      .post(`/admin/work-queue/${itemId}/link-help/dispute-revert/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ target_legacy_member_id: 'LM-twofold', reason: 'Upheld after review.' });
    expect((await confirm()).status).toBe(303);

    const cleared = {
      legacy_member_id: null, historical_person_id: null,
      is_hof: 0, hof_inducted_year: null, tier_status: 'tier0',
    };
    expect(identityOf(holderId)).toEqual(cleared);
    expect(accountHolder('LM-twofold')).toBeNull();

    // The public no longer meets the member as the Hall of Famer: the profile
    // closes to visitors and the record stands on its own page again.
    const visitorProfile = await visit(`/members/${slugFor(holderId)}`);
    expect(visitorProfile.status).toBe(302);
    expect(visitorProfile.headers.location).toMatch(/^\/login\?/);
    const recordPage = await visit('/history/hp-twofold');
    expect(recordPage.status).toBe(200);
    expect(recordPage.text).toContain('Record Wexcombe');
    expect(recordPage.text).not.toContain(`/members/${slugFor(holderId)}`);
    // The member keeps their own profile, without the honor.
    const ownProfile = await visit(`/members/${slugFor(holderId)}`).set('Cookie', cookieFor(holderId));
    expect(ownProfile.status).toBe(200);
    expect(ownProfile.text).toContain('Twofold Wexcombe');
    expect(ownProfile.text).not.toContain('(1997)');

    // The trail names both links, or nobody could later tell the record went.
    const reverts = audits(holderId, 'claim.revert_applied');
    expect(reverts).toHaveLength(1);
    expect(reverts[0].reason_text).toBe('Upheld after review.');
    expect(JSON.parse(String(reverts[0].metadata_json))).toMatchObject({
      work_queue_item_id: itemId, legacy_member_id: 'LM-twofold', historical_person_id: 'hp-twofold',
    });

    // The other member is untouched, in the ledger and in public.
    expect(identityOf(bystanderId)).toEqual({
      legacy_member_id: 'LM-neighbour', historical_person_id: 'hp-neighbour',
      is_hof: 1, hof_inducted_year: 1998, tier_status: 'tier2',
    });
    expect(accountHolder('LM-neighbour')).toBe(bystanderId);
    expect((await visit(`/members/${slugFor(bystanderId)}`)).text).toContain('(1998)');
    expect(audits(bystanderId, 'claim.revert_applied')).toHaveLength(0);

    // Submitted twice: nothing is left to revert, and nothing more is written.
    const grants = () => (db.prepare('SELECT COUNT(*) AS n FROM member_tier_grants WHERE member_id = ?')
      .get(holderId) as { n: number }).n;
    const grantsAfterFirst = grants();
    expect((await confirm()).status).toBe(303);
    expect(identityOf(holderId)).toEqual(cleared);
    expect(grants()).toBe(grantsAfterFirst);
    expect(audits(holderId, 'claim.revert_applied')).toHaveLength(1);
  });
});

describe('an approval names every record it is about to bind', () => {
  const post = (itemId: string, step: string, body: Record<string, string>) => request(createApp())
    .post(`/admin/work-queue/${itemId}/${step}`)
    .set('Cookie', adminCookie())
    .type('form')
    .send({ target_legacy_member_id: '', target_historical_person_id: '', ...body });
  const heldBy = (memberId: string) => db.prepare(
    'SELECT legacy_member_id AS account, historical_person_id AS record FROM members WHERE id = ?',
  ).get(memberId) as { account: string | null; record: string | null };
  /** An old account and a competition record of one person, tied together. */
  function seedPair(key: string): { account: string; record: string } {
    const account = `LM-pair-${key}`;
    const record = `hp-pair-${key}`;
    insertLegacyMember(db, {
      legacy_member_id: account, real_name: `Account ${key}`, display_name: `Account ${key}`,
    });
    insertHistoricalPerson(db, { person_id: record, person_name: `Record ${key}`, legacy_member_id: account });
    return { account, record };
  }

  // Defect caught: an administrator approves one record and the member comes out
  // holding a second one, with its results and honors, that no page had named.
  it.each(['account', 'record'] as const)('names both halves of a tied pair when the %s is chosen', async (chosen) => {
    const memberId = seedRequester();
    const pair = seedPair(`both-${chosen}`);
    await askAdminToLink(memberId, 'Please link my old records.');
    const itemId = String(openItems(memberId)[0].id);
    const body: Record<string, string> = chosen === 'account'
      ? { target_legacy_member_id: pair.account } : { target_historical_person_id: pair.record };

    const preview = await post(itemId, 'link-help/approve', body);
    expect(preview.status).toBe(200);
    expect(heldBy(memberId)).toEqual({ account: null, record: null });

    expect((await post(itemId, 'link-help/approve/confirm', body)).status).toBe(303);
    expect(heldBy(memberId)).toEqual(pair);
    for (const [id, name] of [[pair.account, `Account both-${chosen}`], [pair.record, `Record both-${chosen}`]]) {
      expect(preview.text, 'the confirm page gives the id').toContain(id);
      expect(preview.text, 'the confirm page gives the name').toContain(name);
    }
  });

  // Defect caught: the confirm page announces a second link that will not be
  // made, because the member already holds the other half.
  it.each(['account', 'record'] as const)('does not announce the other half when choosing the %s and the member already holds it', async (chosen) => {
    const memberId = seedRequester();
    const pair = seedPair(`held-${chosen}`);
    if (chosen === 'account') {
      db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(pair.record, memberId);
    } else {
      db.prepare('UPDATE members SET legacy_member_id = ? WHERE id = ?').run(pair.account, memberId);
      db.prepare("UPDATE legacy_members SET claimed_by_member_id = ?, claimed_at = '2026-01-01T00:00:00.000Z' WHERE legacy_member_id = ?")
        .run(memberId, pair.account);
    }
    await askAdminToLink(memberId, 'Please link the other one.');
    const itemId = String(openItems(memberId)[0].id);
    const preview = await post(itemId, 'link-help/approve', chosen === 'account'
      ? { target_legacy_member_id: pair.account } : { target_historical_person_id: pair.record });
    expect(preview.status).toBe(200);
    expect(preview.text).toContain(chosen === 'account' ? pair.account : pair.record);
    expect(preview.text).not.toContain(chosen === 'account' ? pair.record : pair.account);
  });

  // Defect caught: the confirm page offers the old account tied to the record a
  // member already holds, confirming refuses it, and the member never gets it;
  // or making the link puts back a first competition year they have since
  // corrected. A member holding some other person's record is still refused.
  it('gives a member the old account tied to the record they already hold, and refuses it to a holder of another record', async () => {
    const memberId = seedRequester();
    const pair = seedPair('held-confirm');
    db.prepare('UPDATE historical_persons SET first_year = 1985 WHERE person_id = ?').run(pair.record);
    db.prepare('UPDATE members SET historical_person_id = ?, first_competition_year = 1999 WHERE id = ?').run(pair.record, memberId);
    await askAdminToLink(memberId, 'Please link my old account too.');
    const itemId = String(openItems(memberId)[0].id);
    const done = await post(itemId, 'link-help/approve/confirm', { target_legacy_member_id: pair.account });
    expect(done.status).toBe(303);
    expect(heldBy(memberId)).toEqual(pair);
    expect(openItems(memberId)[0].status).toBe('resolved');
    expect(db.prepare('SELECT first_competition_year AS y FROM members WHERE id = ?').get(memberId)).toEqual({ y: 1999 });

    const otherId = seedRequester();
    const other = seedPair('held-other');
    insertHistoricalPerson(db, { person_id: 'hp-pair-somebody', person_name: 'Somebody Else' });
    db.prepare("UPDATE members SET historical_person_id = 'hp-pair-somebody' WHERE id = ?").run(otherId);
    await askAdminToLink(otherId, 'Please link this one.');
    const refused = await post(String(openItems(otherId)[0].id), 'link-help/approve/confirm', { target_legacy_member_id: other.account });
    expect(refused.status).toBe(422);
    expect(heldBy(otherId)).toEqual({ account: null, record: 'hp-pair-somebody' });
  });
});

describe('what the card says about each candidate', () => {
  /** The one list entry naming `id`. */
  const entryFor = (html: string, id: string): string => {
    const found = [...html.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map((m) => m[1]).filter((li) => li.includes(id));
    expect(found, `one entry for ${id}`).toHaveLength(1);
    return found[0].replace(/\s+/g, ' ');
  };

  // Defect caught: a strong match, a middling one and a weak one read alike, or
  // a competition record does not say what reached it, so the administrator
  // cannot weigh the link they are asked to make.
  it('gives the confidence and what reached it for old accounts and competition records alike', async () => {
    const memberId = seedRequester('Confidante Gradewell');
    // Reached by the sign-in address and the exact name: two kinds of evidence.
    insertLegacyMember(db, {
      legacy_member_id: 'LM-grade-strong', legacy_email: `${memberId}@example.com`,
      real_name: 'Confidante Gradewell', display_name: 'Confidante Gradewell',
    });
    // Reached by the exact name alone.
    insertHistoricalPerson(db, { person_id: 'hp-grade-possible', person_name: 'Confidante Gradewell' });
    // Reached only through a recorded variant of the name.
    insertNameVariant(db, {
      canonical_normalized: 'confidante gradewell', variant_normalized: 'connie gradewell',
    });
    insertHistoricalPerson(db, { person_id: 'hp-grade-weak', person_name: 'Connie Gradewell' });
    await askAdminToLink(memberId, 'Please find my old records.');

    const { text } = await itemPageOf(memberId).set('Cookie', adminCookie());
    const strong = entryFor(text, 'LM-grade-strong');
    expect(strong).toContain('Strong match');
    expect(strong).toMatch(/Found through [^&]*their sign-in address/);
    expect(strong).toMatch(/Found through [^&]*their name/);
    const possible = entryFor(text, 'hp-grade-possible');
    expect(possible).toContain('Possible match');
    expect(possible).toContain('Found through their name');
    const weak = entryFor(text, 'hp-grade-weak');
    expect(weak).toContain('Weakest possible match');
    expect(weak).toContain('Found through a variant of their name');
  });

  // Defect caught: the card lists a tied pair under the account alone, so the
  // administrator does not know the account brings somebody's results with it.
  it("names the competition record tied to an old account on that account's entry", async () => {
    const memberId = seedRequester('Tiedly Cardwell');
    insertLegacyMember(db, {
      legacy_member_id: 'LM-card-tied', legacy_email: `${memberId}@example.com`,
      real_name: 'Tiedly Cardwell', display_name: 'Tiedly Cardwell',
    });
    insertHistoricalPerson(db, {
      person_id: 'hp-card-tied', person_name: 'T. J. Cardwell', legacy_member_id: 'LM-card-tied',
    });
    await askAdminToLink(memberId, 'Please find my old records.');
    const { text } = await itemPageOf(memberId).set('Cookie', adminCookie());
    const entry = entryFor(text, 'LM-card-tied');
    expect(entry).toContain('hp-card-tied');
    expect(entry).toContain('T. J. Cardwell');
  });
});

describe('an administrator rejecting a request of their own', () => {
  const asAdmin = (id: string) => `__Host-footbag_session=${createTestSessionJwt({ memberId: id, role: 'admin' })}`;
  async function fileOwn(id: string, realName: string): Promise<string> {
    insertMember(db, {
      id, slug: id.replace(/-/g, '_'), login_email: `${id}@example.com`, is_admin: 1,
      real_name: realName, display_name: realName,
    });
    const filed = await request(createApp()).post(`/members/${slugFor(id)}/contact-admin`)
      .set('Cookie', asAdmin(id)).type('form')
      .send({ category: 'identity_link_issue', message: 'That record is mine.' });
    expect(filed.status).toBe(303);
    return String(openItems(id)[0].id);
  }
  const reject = (itemId: string, by: string) => request(createApp())
    .post(`/admin/work-queue/${itemId}/link-help/reject`).set('Cookie', by).type('form')
    .send({ reason: 'Closing this.' });

  // Defect caught: an administrator closes the dispute they raised, with nobody
  // else having looked at it; or a colleague is refused it too.
  it('is refused a dispute they raised, which a colleague may reject', async () => {
    const holderId = seedRequester();
    const personId = insertHistoricalPerson(db, {
      person_id: 'hp-own-reject', person_name: 'Contested Ownreject', hof_member: 1,
    });
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(personId, holderId);
    const itemId = await fileOwn('admin-own-dispute', 'Rival Ownreject');
    expect(JSON.parse(String(openItems('admin-own-dispute')[0].reason_text)).is_dispute).toBe(true);

    expect((await reject(itemId, asAdmin('admin-own-dispute'))).status).toBe(422);
    expect(openItems('admin-own-dispute')[0].status).toBe('open');
    expect(audits('admin-own-dispute', 'support.help_request_rejected')).toHaveLength(0);

    expect((await reject(itemId, adminCookie())).status).toBe(303);
    expect(openItems('admin-own-dispute')[0].status).toBe('resolved');
  });

  // Defect caught: the bar on disputes also stops an administrator withdrawing
  // an ordinary request of their own, which nothing forbids.
  it('may still reject an ordinary request they raised', async () => {
    const itemId = await fileOwn('admin-own-plain', 'Nobody Elsewhere');
    expect(JSON.parse(String(openItems('admin-own-plain')[0].reason_text)).is_dispute).toBe(false);
    expect((await reject(itemId, asAdmin('admin-own-plain'))).status).toBe(303);
    expect(openItems('admin-own-plain')[0].status).toBe('resolved');
  });
});

describe('approving by choosing the record from a search', () => {
  /** A fresh link-help item. */
  async function linkHelpItem(): Promise<{ memberId: string; itemId: string }> {
    const memberId = seedRequester();
    await askAdminToLink(memberId, 'Please link my old records.');
    return { memberId, itemId: String(openItems(memberId)[0].id) };
  }
  /** The approve form posted, as its pickers or its Approve button post it. */
  function pick(itemId: string, body: Record<string, string>) {
    return request(createApp())
      .post(`/admin/work-queue/${itemId}/link-help/approve`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ target_legacy_member_id: '', target_historical_person_id: '', ...body });
  }
  const chooses = (key: string, id: string) => `name="pick" value="choose:${key}:${id}"`;

  beforeAll(() => {
    insertLegacyMember(db, {
      legacy_member_id: 'LM-pick-1', legacy_user_id: 'pickshred92', legacy_email: 'pick.one@old.example.com',
      real_name: 'Wilhelmina Pickwell', display_name: 'Willa Pickwell', city: 'Portland', country: 'USA',
    });
    insertLegacyMember(db, {
      legacy_member_id: 'LM-pick-2', real_name: 'Wilhelmina Pickother', display_name: 'Wilhelmina Pickother',
    });
    const holderId = insertMember(db, { real_name: 'Pick Holder', display_name: 'Pick Holder' });
    insertLegacyMember(db, {
      legacy_member_id: 'LM-pick-claimed', real_name: 'Wilhelmina Pickclaimed', display_name: 'Wilhelmina Pickclaimed',
      claimed_by_member_id: holderId, claimed_at: '2026-01-01T00:00:00.000Z',
    });
    // A real record id carries colons; the choice must reach the form whole.
    insertHistoricalPerson(db, { person_id: 'master_person::pick0001', person_name: 'Pickford Oldtimer' });
  });

  // Defect caught: the account search offers nothing an administrator can
  // choose, offers an account another member already holds, or writes
  // something while only searching.
  it('finds unclaimed accounts by part of a name, never a claimed one, and writes nothing', async () => {
    const { memberId, itemId } = await linkHelpItem();
    const res = await pick(itemId, { pick: 'search:account', pick_q: 'wilhelmina pick' });
    expect(res.status).toBe(200);
    expect(res.text).toContain(chooses('account', 'LM-pick-1'));
    expect(res.text).toContain(chooses('account', 'LM-pick-2'));
    expect(res.text).not.toContain(chooses('account', 'LM-pick-claimed'));
    expect(openItems(memberId)[0].status).toBe('open');
    expect(audits(memberId, 'support.help_request_approved')).toHaveLength(0);
  });

  // Defect caught: an administrator holding the account's old id, username or
  // address cannot find it by that, or a fragment of an address lists accounts.
  it('finds one account by its exact id, username or email, and an email only whole', async () => {
    const { itemId } = await linkHelpItem();
    for (const q of ['LM-pick-1', 'pickshred92', 'pick.one@old.example.com']) {
      const res = await pick(itemId, { pick: 'search:account', pick_q: q });
      expect(res.text, `searching ${q}`).toContain(chooses('account', 'LM-pick-1'));
      expect(res.text, `searching ${q}`).not.toContain(chooses('account', 'LM-pick-2'));
    }
    const fragment = await pick(itemId, { pick: 'search:account', pick_q: 'old.example.com' });
    expect(fragment.text).not.toContain('choose:account:');
    const short = await pick(itemId, { pick: 'search:account', pick_q: 'w' });
    expect(short.text).not.toContain('choose:account:');
  });

  // Defect caught: a chosen account is not carried in the form, so Approve
  // posts nothing and the administrator is told to choose again; or choosing a
  // historical record keeps the account too, so the approval is refused.
  it('carries the chosen record into the form, one record at a time, and previews it', async () => {
    const { itemId } = await linkHelpItem();
    const chosen = await pick(itemId, { pick: 'choose:account:LM-pick-1' });
    expect(chosen.status).toBe(200);
    expect(chosen.text).toMatch(/name="target_legacy_member_id" value="LM-pick-1"/);

    const record = await pick(itemId, {
      pick: 'search:record', pick_q: 'pickford', target_legacy_member_id: 'LM-pick-1',
    });
    expect(record.text).toContain(chooses('record', 'master_person::pick0001'));
    const switched = await pick(itemId, {
      pick: 'choose:record:master_person::pick0001', target_legacy_member_id: 'LM-pick-1',
    });
    expect(switched.text).toMatch(/name="target_historical_person_id" value="master_person::pick0001"/);
    expect(switched.text).toMatch(/name="target_legacy_member_id" value=""/);

    const removed = await pick(itemId, { pick: 'remove:record', target_historical_person_id: 'master_person::pick0001' });
    expect(removed.text).toMatch(/name="target_historical_person_id" value=""/);

    // The form as the pickers left it previews the chosen account.
    const preview = await pick(itemId, { target_legacy_member_id: 'LM-pick-1' });
    expect(preview.status).toBe(200);
    expect(preview.text).toContain('Willa Pickwell');
    expect(preview.text).toContain('/link-help/approve/confirm');
  });

  // Defect caught: an id the pickers never offered is accepted, or is shown
  // back on the form as though it had been chosen.
  it('refuses an account id the search never offered, keeping the item open', async () => {
    const { memberId, itemId } = await linkHelpItem();
    const res = await pick(itemId, { target_legacy_member_id: 'LM-pick-forged' });
    expect(res.status).toBe(422);
    expect(openItems(memberId)[0].status).toBe('open');
    const redrawn = await pick(itemId, { pick: 'open:account', target_legacy_member_id: 'LM-pick-forged' });
    expect(redrawn.text).toMatch(/name="target_legacy_member_id" value=""/);
  });

  // Defect caught: the retired lookup page still answers, a second home for
  // the account search that the approve form now owns.
  it('no longer serves the standalone legacy-accounts page', async () => {
    const res = await request(createApp()).get('/admin/legacy-accounts').set('Cookie', adminCookie());
    expect(res.status).toBe(404);
  });
});
