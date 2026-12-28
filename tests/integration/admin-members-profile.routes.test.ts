/**
 * Administrator correction of a member's profile details, from the member
 * record.
 *
 * The member's own profile is the ordinary path for these fields; this surface
 * is the backstop for when they cannot use it. So the suite pins that the
 * correction obeys the member's own rules rather than a looser set, that the
 * reason is optional, that the audit row records each changed value before and
 * after rather than only which fields moved, and that the member's written
 * biography is unreachable from here.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, insertMemberLink, insertErasureLog, completeOnboarding, createTestSessionJwt } from '../fixtures/factories';
import { Browser, theForm } from '../fixtures/formBrowser';
import { regionPickerEntries } from '../../src/services/memberLocationRules';

const { dbPath } = setTestEnv('3439');

const ADMIN_ID = 'pc_admin';
const TARGET_ID = 'pc_target';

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

function targetRow(): {
  city: string | null; region: string | null; country: string | null;
  bio: string | null; phone: string | null; searchable: number;
} {
  return db((conn) => conn.prepare(
    'SELECT city, region, country, bio, phone, searchable FROM members WHERE id = ?',
  ).get(TARGET_ID)) as {
    city: string | null; region: string | null; country: string | null;
    bio: string | null; phone: string | null; searchable: number;
  };
}

function corrections(): Array<{ reason_text: string; metadata_json: string }> {
  return db((conn) => conn.prepare(
    "SELECT reason_text, metadata_json FROM audit_entries WHERE action_type = 'member.profile_corrected' AND entity_id = ? ORDER BY id",
  ).all(TARGET_ID)) as Array<{ reason_text: string; metadata_json: string }>;
}

function correctionAuditIds(): string[] {
  return db((conn) => (conn.prepare(
    "SELECT id FROM audit_entries WHERE action_type = 'member.profile_corrected' AND entity_id = ?",
  ).all(TARGET_ID) as Array<{ id: string }>).map((r) => r.id));
}

/** The outbox key of every correction notice sent to the target. */
function correctionNotices(): string[] {
  return db((conn) => (conn.prepare(
    "SELECT idempotency_key FROM outbox_emails"
    + " WHERE recipient_member_id = ? AND template_key = 'member_record_corrected'",
  ).all(TARGET_ID) as Array<{ idempotency_key: string }>).map((r) => r.idempotency_key));
}

/** The whole profile, as the form posts it, with one field overridden. */
function submission(over: Record<string, string> = {}): Record<string, string> {
  return {
    city: 'Wellington',
    region: '',
    country: 'New Zealand',
    phone: '',
    whatsapp: '',
    emailVisibility: 'private',
    phoneVisible: '0',
    whatsappVisible: '0',
    searchable: '1',
    firstCompetitionYear: '',
    birthDay: '4',
    birthMonth: '7',
    birthYear: '1990',
    showCompetitiveResults: '1',
    showFirstCompetitionYear: '0',
    showGender: '0',
    gender: 'undisclosed',
    reason: 'Member reported the wrong city at registration.',
    ...over,
  };
}

beforeAll(async () => {
  const conn = createTestDb(dbPath);
  insertMember(conn, {
    id: ADMIN_ID, slug: 'pc-admin', display_name: 'Ada Admin', real_name: 'Ada Admin',
    login_email: 'pc-admin@example.com', is_admin: 1,
  });
  insertMember(conn, {
    id: TARGET_ID, slug: 'pc-target', display_name: 'Tam Target', real_name: 'Tam Target',
    login_email: 'pc-target@example.com', city: 'Aukland', country: 'New Zealand',
  });
  completeOnboarding(conn, ADMIN_ID);
  completeOnboarding(conn, TARGET_ID);
  // Seeded to match the baseline submission below, so a test that varies one
  // field is varying exactly one field. Without this every submission also
  // carries a first-time birth date and gender, and no case can distinguish a
  // real change from the fixture catching up.
  conn.prepare(
    "UPDATE members SET bio = ?, birth_date = '1990-07-04', gender = 'undisclosed',"
    + " region = NULL, show_first_competition_year = 0 WHERE id = ?",
  ).run('My own words about me.', TARGET_ID);
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('the record offers the correction form on the current values', () => {
  it('prefills what the record holds, so an untouched field is not cleared', async () => {
    const res = await request(createApp())
      .get(`/admin/members/${TARGET_ID}`)
      .set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Correct the Profile Details');
    expect(res.text).toContain('value="Aukland"');
    expect(res.text).toContain('value="New Zealand"');
  });

  it('offers the state or province as the same picked list the member forms use', async () => {
    // An administrator typing a region would store a spelling the member forms
    // never could, and a typed region for a country the forms ask none of is
    // ignored on save, so a correction would vanish silently.
    const res = await request(createApp())
      .get(`/admin/members/${TARGET_ID}`)
      .set('Cookie', adminCookie());
    // The member lives in New Zealand, which has no list: the field is hidden
    // with nothing in it, and every entry waits in the template for the script
    // to copy in if the administrator changes the country.
    expect(res.text).not.toMatch(/<input[^>]*id="p_region"/);
    const select = /<select id="p_region"[\s\S]*?<\/select>/.exec(res.text)?.[0] ?? '';
    expect(select).not.toMatch(/<option [^>]*value="[A-Z]{2}-/);
    const template = /<template data-region-options>[\s\S]*?<\/template>/.exec(res.text)?.[0] ?? '';
    for (const entry of regionPickerEntries()) {
      expect(template, entry.value).toContain(`value="${entry.value}"`);
    }
  });

  it('previews a picked state as its two-letter code', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${TARGET_ID}/profile`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({ city: 'Aukland', country: 'Australia', region: 'AU-VIC' }));
    expect(res.status).toBe(200);
    expect(res.text).toContain('VIC');
    expect(res.text).not.toContain('AU-VIC</');
    expect(targetRow().region).toBeNull();
  });

  it('does not offer the biography, which is the member\'s own words', async () => {
    const res = await request(createApp())
      .get(`/admin/members/${TARGET_ID}`)
      .set('Cookie', adminCookie());
    expect(res.text).not.toContain('My own words about me.');
  });
});

describe('a correction sent through the rendered form', () => {
  const facts = { city: 'Helsinki', region: null, country: 'Finland', birth_date: '1980-04-05', gender: 'undisclosed' as const };
  const page = (id: string) => `/admin/members/${id}`;
  let n = 0;

  function subject(over: Partial<Parameters<typeof insertMember>[1]> = {}): string {
    n += 1;
    return db((conn) => insertMember(conn, { ...facts, slug: `pc_form_${n}`, login_email: `pc-form-${n}@example.com`, ...over }));
  }
  function stored(id: string): Record<string, unknown> {
    return db((conn) => conn.prepare(
      'SELECT show_competitive_results, show_first_competition_year, phone, bio FROM members WHERE id = ?',
    ).get(id)) as Record<string, unknown>;
  }
  async function send(id: string, values: Record<string, string>, untick: string[] = []) {
    const admin = new Browser(createApp()).signedInAs({ id: ADMIN_ID }, 'admin');
    const form = theForm(await admin.visit(page(id)), `${page(id)}/profile`);
    for (const field of form.fields) if (untick.includes(field.name) && field.type === 'checkbox') field.on = false;
    const preview = await admin.submit(form, { ...values, reason: 'The member asked.' });
    expect(preview.status, preview.html.match(/role="alert">[^<]*/g)?.join()).toBe(200);
    await admin.submit(theForm(preview, `${page(id)}/profile/confirm`));
    return [...preview.html.matchAll(/<dd>([^<]*) &rarr; ([^<]*)<\/dd>/g)].map(([, before, after]) => [before, after]);
  }

  // Defect caught: an administrator correcting only the phone of a member who
  // hides their competition history is told it is about to be published, or one
  // asked to hide it is told nothing would change.
  it('previews and stores the two competition boxes as the page shows them, ticked or not', async () => {
    const hidden = subject({ show_competitive_results: 0, show_first_competition_year: 0 });
    expect(await send(hidden, { phone: '+358 40 1' })).toEqual([['(none)', '+358 40 1']]);
    expect(stored(hidden)).toMatchObject({ phone: '+358 40 1', show_competitive_results: 0, show_first_competition_year: 0 });

    const shown = subject();
    expect(await send(shown, {}, ['showCompetitiveResults', 'showFirstCompetitionYear']))
      .toEqual([['Yes', 'No'], ['Yes', 'No']]);
    expect(stored(shown)).toMatchObject({ show_competitive_results: 0, show_first_competition_year: 0 });
  });

  // Defect caught: a biography carried over from the old site, longer than the
  // member's own form allows, refuses every correction an administrator makes.
  // The longest one held is about 15,000 characters.
  it('corrects a member whose stored biography is over the member form\'s limit, leaving their words', async () => {
    const bio = 'a'.repeat(15300);
    const id = subject({ bio });
    await send(id, { phone: '+358 40 5' });
    expect(stored(id)).toMatchObject({ phone: '+358 40 5', bio });
  });

  // Defect caught: a member with no links gives the administrator no box to
  // add one in, though the page says links can be corrected.
  it('offers an empty row for each link the member could still add', async () => {
    const linkRows = async (id: string) => {
      const admin = new Browser(createApp()).signedInAs({ id: ADMIN_ID }, 'admin');
      return theForm(await admin.visit(page(id)), `${page(id)}/profile`).fields
        .filter((f) => f.name === 'link_url').map((f) => f.value);
    };
    expect(await linkRows(subject())).toEqual(['', '', '']);
    const one = subject();
    db((conn) => insertMemberLink(conn, one, { label: 'My club', url: 'https://example.com/club' }));
    expect(await linkRows(one)).toEqual(['https://example.com/club', '', '']);
  });
});

describe('the preview writes nothing and reports what would move', () => {
  it('names the changed field with its value before and after', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${TARGET_ID}/profile`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission());

    expect(res.status).toBe(200);
    expect(res.text).toContain('City');
    expect(res.text).toContain('Aukland');
    expect(res.text).toContain('Wellington');
    expect(targetRow().city).toBe('Aukland');
    expect(corrections()).toHaveLength(0);
  });

  it('reports a submission that changes nothing as changing nothing', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${TARGET_ID}/profile`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({ city: 'Aukland' }));
    expect(res.status).toBe(200);
    expect(res.text).toContain('Nothing would change');
  });

  // Defect caught: a review that found nothing to change still offers the
  // button that applies it.
  it('offers the confirm button only when something would change', async () => {
    const review = async (city: string) => (await request(createApp())
      .post(`/admin/members/${TARGET_ID}/profile`)
      .set('Cookie', adminCookie()).type('form').send(submission({ city }))).text;
    const button = `action="/admin/members/${TARGET_ID}/profile/confirm"`;
    expect(await review('Aukland')).not.toContain(button);
    expect(await review('Dunedin')).toContain(button);
  });
});

describe('the correction obeys the rules the member\'s own form applies', () => {
  it('refuses a country the member\'s own save would refuse, writing nothing', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${TARGET_ID}/profile/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({ country: 'Freedonia', region: '' }));
    expect(res.status).toBe(422);
    expect(targetRow().country).toBe('New Zealand');
  });

  it('refuses a blank city, which is a required profile field', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${TARGET_ID}/profile/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({ city: '' }));
    expect(res.status).toBe(422);
    expect(targetRow().city).toBe('Aukland');
  });

  // Defect caught: a wrong city cannot be put right without inventing a reason,
  // or the member's email shows a note nobody wrote.
  it('makes a correction with no reason, holding none and emailing no note', async () => {
    const id = db((conn) => insertMember(conn, {
      slug: 'pc_unsaid', login_email: 'pc-unsaid@example.com', city: 'Aukland', country: 'New Zealand',
    }));
    const send = (path: string) => request(createApp())
      .post(`/admin/members/${id}/${path}`).set('Cookie', adminCookie())
      .type('form').send(submission({ reason: '   ' }));
    const review = await send('profile');
    expect(review.status).toBe(200);
    expect(review.text).toContain('name="reason" value=""');

    expect((await send('profile/confirm')).status).toBe(303);
    expect(db((conn) => conn.prepare('SELECT city FROM members WHERE id = ?').get(id))).toEqual({ city: 'Wellington' });
    expect(db((conn) => conn.prepare(
      "SELECT reason_text FROM audit_entries WHERE action_type = 'member.profile_corrected' AND entity_id = ?",
    ).all(id))).toEqual([{ reason_text: null }]);
    const mail = db((conn) => conn.prepare(
      "SELECT body_text FROM outbox_emails WHERE recipient_member_id = ? AND template_key = 'member_record_corrected'",
    ).all(id)) as Array<{ body_text: string }>;
    expect(mail).toHaveLength(1);
    expect(mail[0].body_text).not.toMatch(/note:|null/);
  });
});

describe('the correction writes the values and records them', () => {
  it('applies the change and audits each moved field before and after', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${TARGET_ID}/profile/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({ phone: '+64 21 555 0100', searchable: '0' }));
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe(`/admin/members/${TARGET_ID}`);

    const row = targetRow();
    expect(row.city).toBe('Wellington');
    expect(row.phone).toBe('+64 21 555 0100');
    expect(row.searchable).toBe(0);

    const rows = corrections();
    expect(rows).toHaveLength(1);
    expect(rows[0].reason_text).toBe('Member reported the wrong city at registration.');
    const meta = JSON.parse(rows[0].metadata_json) as {
      fields: string[]; before: Record<string, unknown>; after: Record<string, unknown>;
    };
    expect(meta.fields).toContain('city');
    expect(meta.before.city).toBe('Aukland');
    expect(meta.after.city).toBe('Wellington');
    // The flags are recorded as stored, so the trail says what the value was.
    expect(meta.before.searchable).toBe(1);
    expect(meta.after.searchable).toBe(0);
  });

  it('tells the member what changed and why, without sending the values', () => {
    const mail = db((conn) =>
      conn.prepare(`
        SELECT template_key, body_text FROM outbox_emails
        WHERE recipient_member_id = ? AND template_key = 'member_record_corrected'
      `).get(TARGET_ID)) as { template_key: string; body_text: string } | undefined;

    expect(mail?.template_key).toBe('member_record_corrected');
    expect(mail?.body_text).toContain('your city');
    expect(mail?.body_text).toContain('Member reported the wrong city at registration.');
    // The values stay off the wire: the address on file may be exactly what was
    // wrong, which is a common reason for the correction in the first place.
    expect(mail?.body_text).not.toContain('Wellington');
    expect(mail?.body_text).not.toContain('+64 21 555 0100');
  });

  // Defect caught: the notice's key carries the send time, so a retried send
  // of the same correction mails the member twice instead of collapsing.
  it('keys the notice on the correction it reports, never on a clock', () => {
    const notices = correctionNotices();
    const auditIds = correctionAuditIds();
    expect(notices).toHaveLength(1);
    expect(auditIds).toHaveLength(1);
    expect(notices[0]).toBe(`member_record_corrected:${auditIds[0]}:${TARGET_ID}`);
  });

  it('leaves the biography exactly as the member wrote it', () => {
    expect(targetRow().bio).toBe('My own words about me.');
  });

  it('records nothing further when the same submission is applied again', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${TARGET_ID}/profile/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({ city: 'Wellington', phone: '+64 21 555 0100', searchable: '0' }));
    expect(res.status).toBe(303);
    expect(corrections()).toHaveLength(1);
    expect(correctionNotices()).toHaveLength(1);
  });

  // Defect caught: a key that names only the member collapses a genuinely new
  // correction onto the first, so the member is never told about it.
  it('sends a fresh notice for a second, different correction', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${TARGET_ID}/profile/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({
        city: 'Christchurch', phone: '+64 21 555 0100', searchable: '0',
        reason: 'Member moved and asked us to update the city.',
      }));
    expect(res.status).toBe(303);

    const auditIds = correctionAuditIds();
    expect(auditIds).toHaveLength(2);
    expect(correctionNotices().sort()).toEqual(
      auditIds.map((id) => `member_record_corrected:${id}:${TARGET_ID}`).sort(),
    );
  });
});

describe('a crafted submission cannot reach past the profile fields', () => {
  it('ignores a posted biography and extra privileged columns', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${TARGET_ID}/profile/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({
        city: 'Dunedin',
        bio: 'Words an administrator put in their mouth.',
        is_admin: '1',
        slug: 'taken-over',
      }));
    expect(res.status).toBe(303);

    expect(targetRow().bio).toBe('My own words about me.');
    const member = db((conn) =>
      conn.prepare('SELECT is_admin, slug FROM members WHERE id = ?').get(TARGET_ID)) as
      { is_admin: number; slug: string };
    expect(member.is_admin).toBe(0);
    expect(member.slug).toBe('pc-target');
  });
});

/**
 * Deletion is final: a member who wants to come back opens a new account and
 * asks an administrator to link it, rather than the old record being edited
 * back into use. And an account whose personal data has been erased has nothing
 * left to correct, so a correction there would write erased data back onto a
 * record the platform has already promised to have cleared.
 */
describe('a deleted or erased account is not correctable', () => {
  const DELETED_ID = 'pc_deleted';
  const PURGED_ID = 'pc_purged';

  beforeAll(() => {
    db((conn) => {
      insertMember(conn, {
        id: DELETED_ID, slug: 'pc-deleted', display_name: 'Del Eted', real_name: 'Del Eted',
        login_email: 'pc-deleted@example.com', city: 'Wellington', country: 'New Zealand',
      });
      insertMember(conn, {
        id: PURGED_ID, slug: 'pc-purged', display_name: 'Pur Ged', real_name: 'Pur Ged',
        login_email: 'pc-purged@example.com', city: 'Wellington', country: 'New Zealand',
      });
      completeOnboarding(conn, DELETED_ID);
      completeOnboarding(conn, PURGED_ID);
      conn.prepare("UPDATE members SET deleted_at = '2026-09-01T00:00:00.000Z' WHERE id = ?")
        .run(DELETED_ID);
      // A purged row as the erasure path actually leaves it: the schema refuses
      // one that keeps its credentials, so a fixture that set the marker alone
      // would be a state the platform can never reach.
      conn.prepare(
        "UPDATE members SET personal_data_purged_at = '2026-09-01T00:00:00.000Z',"
        + ' login_email = NULL, login_email_normalized = NULL, password_hash = NULL,'
        + ' password_changed_at = NULL, city = NULL, region = NULL, phone = NULL,'
        + " whatsapp = NULL, birth_date = NULL, bio = '' WHERE id = ?",
      ).run(PURGED_ID);
      insertErasureLog(conn, PURGED_ID, { erasure_kind: 'account_pii_purge' });
    });
  });

  it('does not offer the form on a deleted account', async () => {
    const res = await request(createApp())
      .get(`/admin/members/${DELETED_ID}`)
      .set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('Correct the Profile Details');
  });

  it('does not offer the form on an erased account', async () => {
    const res = await request(createApp())
      .get(`/admin/members/${PURGED_ID}`)
      .set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('Correct the Profile Details');
  });

  it('refuses a crafted correction on a deleted account', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${DELETED_ID}/profile/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({ city: 'Dunedin' }));
    expect(res.status).toBe(422);

    const row = db((conn) =>
      conn.prepare('SELECT city FROM members WHERE id = ?').get(DELETED_ID)) as { city: string };
    expect(row.city).toBe('Wellington');
  });

  it('refuses a crafted correction on an erased account, so nothing is written back', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${PURGED_ID}/profile/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({ city: 'Dunedin' }));
    expect(res.status).toBe(422);

    const row = db((conn) =>
      conn.prepare('SELECT city FROM members WHERE id = ?').get(PURGED_ID)) as { city: string | null };
    // Still erased. This is the assertion the whole case exists for.
    expect(row.city).toBeNull();
  });
});

/**
 * The profile form read through its schema. A field posted twice is refused
 * with its message beside the field and nothing written; the form comes back
 * holding what was typed; and the admin form's own reading of an unticked box
 * (absent, since it pairs no hidden value with it) and of a blank contact-email
 * setting is unchanged.
 */
describe('the profile correction reads its form through a schema', () => {
  const SHAPE_ID = 'pc_shape';

  function shapeRow(): unknown {
    return db((conn) => conn.prepare('SELECT * FROM members WHERE id = ?').get(SHAPE_ID));
  }

  function shapeCorrections(): number {
    return db((conn) => (conn.prepare(
      "SELECT COUNT(*) AS n FROM audit_entries WHERE action_type = 'member.profile_corrected' AND entity_id = ?",
    ).get(SHAPE_ID) as { n: number }).n);
  }

  /** The baseline submission as a form body, so a field can be sent twice. */
  function formBody(over: Record<string, string> = {}, omit: string[] = []): URLSearchParams {
    const fields = submission(over);
    for (const key of omit) delete fields[key];
    return new URLSearchParams(fields);
  }

  /** The markup of one field's block, from its input to the block's end. */
  function fieldBlock(html: string, inputId: string): string {
    const at = html.indexOf(`id="${inputId}"`);
    expect(at, `the record renders the ${inputId} input`).toBeGreaterThan(-1);
    return html.slice(at, html.indexOf('</div>', at));
  }

  beforeAll(() => {
    db((conn) => {
      insertMember(conn, {
        id: SHAPE_ID, slug: 'pc-shape', display_name: 'Sha Pe', real_name: 'Sha Pe',
        login_email: 'pc-shape@example.com', city: 'Aukland', country: 'New Zealand',
        searchable: 1, email_visibility: 'members', phone_visible: 1,
      });
      completeOnboarding(conn, SHAPE_ID);
    });
  });

  it('refuses a city posted twice beside the City field, writing nothing', async () => {
    const before = shapeRow();
    const body = formBody({ city: 'Wellington' });
    body.append('city', 'Dunedin');
    const res = await request(createApp())
      .post(`/admin/members/${SHAPE_ID}/profile/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(body.toString());
    expect(res.status).toBe(422);
    expect(fieldBlock(res.text, 'p_city')).toContain('class="form-field-error"');
    expect(shapeRow()).toEqual(before);
    expect(shapeCorrections()).toBe(0);
  });

  it('brings the form back holding what was typed, and the corrected resubmission saves', async () => {
    const body = formBody({ city: 'Typedtown', whatsappVisible: '1', reason: 'Typed reason' }, ['searchable']);
    body.append('phone', '+64 21 555 0199');
    const res = await request(createApp())
      .post(`/admin/members/${SHAPE_ID}/profile`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(body.toString());
    expect(res.status).toBe(422);

    const at = res.text.indexOf(`action="/admin/members/${SHAPE_ID}/profile"`);
    expect(res.text.slice(res.text.lastIndexOf('<details', at), at)).toMatch(/<details[^>]* open/);
    expect(fieldBlock(res.text, 'p_city')).toContain('value="Typedtown"');
    expect(fieldBlock(res.text, 'p_reason')).toContain('value="Typed reason"');
    expect(fieldBlock(res.text, 'p_whatsapp_vis')).toMatch(/value="1"\s+checked/);
    // Left unticked in the submission, though the stored record has it ticked.
    expect(fieldBlock(res.text, 'p_searchable')).not.toMatch(/value="1"\s+checked/);
    const phone = fieldBlock(res.text, 'p_phone');
    expect(phone).toContain('class="form-field-error"');
    expect(phone).toContain('value=""');

    const fixed = await request(createApp())
      .post(`/admin/members/${SHAPE_ID}/profile`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(formBody({ city: 'Typedtown', phone: '+64 21 555 0199', reason: 'Typed reason' }).toString());
    expect(fixed.status).toBe(200);
  });

  // The record's checkboxes have no hidden "0" beside them, so an unticked box
  // is absent from the body a browser sends; the stored record has both ticked.
  it('saves an absent box as unticked and a blank contact-email setting as private', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${SHAPE_ID}/profile/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(formBody({ emailVisibility: '' }, ['searchable', 'phoneVisible']).toString());
    expect(res.status).toBe(303);
    const row = db((conn) => conn.prepare(
      'SELECT searchable, phone_visible, email_visibility FROM members WHERE id = ?',
    ).get(SHAPE_ID)) as { searchable: number; phone_visible: number; email_visibility: string };
    expect(row.searchable).toBe(0);
    expect(row.phone_visible).toBe(0);
    expect(row.email_visibility).toBe('private');
  });

  // Defect caught: the confirmation carries a blank setting forward instead of
  // the one the preview resolved, so what is committed is not what was shown.
  it('carries a blank contact-email setting to the confirmation as private', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${SHAPE_ID}/profile`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(formBody({ emailVisibility: '' }).toString());
    expect(res.status).toBe(200);
    expect(res.text).toContain('name="emailVisibility" value="private"');
  });

  it('saves two links posted as the form posts them, in their order', async () => {
    const body = formBody({ city: 'Linkton' });
    body.append('link_label', 'First site');
    body.append('link_url', 'https://one.example');
    body.append('link_label', 'Second site');
    body.append('link_url', 'https://two.example');
    const res = await request(createApp())
      .post(`/admin/members/${SHAPE_ID}/profile/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(body.toString());
    expect(res.status).toBe(303);
    const links = db((conn) => conn.prepare(
      // ordering-is-the-contract: the slots are stored in the order the form posted them.
      'SELECT label, url FROM member_links WHERE member_id = ? ORDER BY sort_order, id',
    ).all(SHAPE_ID)) as Array<{ label: string; url: string }>;
    // Stored in the normalised form a published link takes.
    expect(links).toEqual([
      { label: 'First site', url: 'https://one.example/' },
      { label: 'Second site', url: 'https://two.example/' },
    ]);
  });
});

describe('the route is administrator-only', () => {
  it('refuses an authenticated non-administrator', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${TARGET_ID}/profile/confirm`)
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: TARGET_ID, role: 'member' })}`)
      .type('form')
      .send(submission());
    expect(res.status).toBe(403);
  });
});
