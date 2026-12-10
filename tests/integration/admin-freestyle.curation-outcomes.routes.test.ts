/**
 * Every freestyle curator action that changes something tells the curator it
 * took: the page the action returns to shows a success message in the success
 * tone, carried by the one-shot flash, and a plain load of that page shows none.
 *
 * Each case follows the redirect the way a browser does, sending the flash
 * cookie back on the next GET. The expected message is read from the exported
 * message table, so a case names the action's own message without restating
 * page copy. The table is loaded after setTestEnv, so the database module opens
 * the test database.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { flashCookieOf } from '../fixtures/flashCookie';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertFreestyleTrick,
  insertFreestyleTrickAlias,
  insertFreestyleTrickSource,
  insertFreestyleTrickSourceLink,
  insertFreestyleTrickModifier,
  insertFreestyleTrickModifierLink,
  insertFreestyleGlossaryTerm,
  insertConsecutiveKicksRecord,
  createTestSessionJwt,
} from '../fixtures/factories';
import type { CURATION_SUCCESS as CurationMessages } from '../../src/services/freestyleCurationService';

const { dbPath } = setTestEnv('4824');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;
let MESSAGES: typeof CurationMessages;

const ADMIN_ID = 'aaaaaaaa-0000-0000-0000-00000000c824';
const TRICK = 'outcome_host';
const EDIT = `/admin/freestyle/tricks/${TRICK}/edit`;
const SOURCE_ID = 'outcome-src';
const CONSECUTIVE_ID = 'ckr-outcome-delete';

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, {
    id: ADMIN_ID, slug: 'outcome_admin', display_name: 'Outcome Admin',
    login_email: 'outcome-admin@example.com', is_admin: 1,
  });
  insertFreestyleTrick(db, {
    slug: 'whirl', canonical_name: 'whirl', adds: '3', trick_family: 'whirl',
    category: 'dex', review_status: 'curated', is_active: 1,
  });
  insertFreestyleTrick(db, {
    slug: TRICK, canonical_name: 'outcome host', adds: '4', trick_family: 'whirl',
    base_trick: 'whirl', category: 'compound', review_status: 'curated', is_active: 1,
  });
  insertFreestyleTrickAlias(db, 'edit_me', TRICK, 'Edit Me');
  insertFreestyleTrickAlias(db, 'remove_me', TRICK, 'Remove Me');
  insertFreestyleTrickSource(db, { id: SOURCE_ID, source_label: 'Outcome Source' });
  insertFreestyleTrickSource(db, { id: 'detach-src', source_label: 'Detach Source' });
  insertFreestyleTrickSourceLink(db, TRICK, 'detach-src');
  insertFreestyleTrickModifier(db, { slug: 'outcome_mod', modifier_name: 'outcome mod', add_bonus: 1, modifier_type: 'body' });
  insertFreestyleTrickModifier(db, { slug: 'detach_mod', modifier_name: 'detach mod', add_bonus: 1, modifier_type: 'body' });
  insertFreestyleTrickModifierLink(db, TRICK, 'detach_mod', 1);
  insertFreestyleTrickModifier(db, {
    slug: 'saved_mod', modifier_name: 'Saved Mod', add_bonus: 1, add_bonus_rotational: 1, modifier_type: 'body',
  });
  insertFreestyleGlossaryTerm(db, { slug: 'removable_term' });
  insertConsecutiveKicksRecord(db, { id: CONSECUTIVE_ID });
  createApp = await importApp();
  ({ CURATION_SUCCESS: MESSAGES } = await import('../../src/services/freestyleCurationService'));
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

const admin = () => `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`;

async function get(path: string, cookie: string) {
  return request(await createApp()).get(path).set('Cookie', cookie);
}

async function post(path: string, body: Record<string, string> = {}) {
  return request(await createApp()).post(path).type('form').send(body).set('Cookie', admin());
}

/** The success banners a page draws, by their text. */
function successBanners(html: string): string[] {
  return [...html.matchAll(/<div class="form-success-banner" role="status">([^<]*)<\/div>/g)].map((m) => m[1]);
}

/**
 * Post the action, follow its redirect with the flash, and return where it
 * landed, the banners that page shows, and those a plain load of it shows.
 */
async function actAndLand(path: string, body: Record<string, string> = {}) {
  const res = await post(path, body);
  expect(res.status, path).toBe(303);
  const to = res.headers.location as string;
  const landed = await get(to, `${admin()}; ${flashCookieOf(res)}`);
  expect(landed.status, to).toBe(200);
  const plain = await get(to, admin());
  return { to, landed: successBanners(landed.text), plain: successBanners(plain.text) };
}

type MessageKey = keyof typeof CurationMessages;

// Each row is one curator action and the page it returns to. Defect caught: an
// action that lands returns silently, so after cutover a curator, whose admin
// screens are the only way to change this content, cannot tell the change took;
// or the message shows again on a later plain visit, reporting a change that
// did not just happen.
const ACTIONS: Array<{ name: string; path: string; body?: Record<string, string>; to: string; message: MessageKey }> = [
  { name: 'add alias',       path: `/admin/freestyle/tricks/${TRICK}/aliases`,
    body: { aliasText: 'Fresh Word', aliasType: 'common' },        to: EDIT, message: 'aliasAdded' },
  { name: 'save alias',      path: `/admin/freestyle/tricks/${TRICK}/aliases/edit_me`,
    body: { aliasType: 'technical' },                              to: EDIT, message: 'aliasSaved' },
  { name: 'remove alias',    path: `/admin/freestyle/tricks/${TRICK}/aliases/remove_me/delete`,
                                                                   to: EDIT, message: 'aliasRemoved' },
  { name: 'attach source',   path: `/admin/freestyle/tricks/${TRICK}/sources`,
    body: { sourceId: SOURCE_ID },                                 to: EDIT, message: 'sourceAttached' },
  { name: 'detach source',   path: `/admin/freestyle/tricks/${TRICK}/sources/detach-src/delete`,
                                                                   to: EDIT, message: 'sourceDetached' },
  { name: 'attach modifier', path: `/admin/freestyle/tricks/${TRICK}/modifiers`,
    body: { modifierSlug: 'outcome_mod', applyOrder: '1' },        to: EDIT, message: 'modifierAttached' },
  { name: 'detach modifier', path: `/admin/freestyle/tricks/${TRICK}/modifiers/detach_mod/1/delete`,
                                                                   to: EDIT, message: 'modifierDetached' },
  { name: 'create source',   path: '/admin/freestyle/sources',
    body: { id: 'created-src', sourceType: 'curated', sourceLabel: 'Created Source', retrievedAt: '2026-05-01T00:00:00.000Z' },
    to: '/admin/freestyle/sources', message: 'sourceCreated' },
  { name: 'create modifier', path: '/admin/freestyle/modifiers',
    body: { slug: 'created_mod', modifierName: 'Created Mod', addBonus: '1', modifierType: 'body', notes: '' },
    to: '/admin/freestyle/modifiers', message: 'modifierCreated' },
  { name: 'save modifier',   path: '/admin/freestyle/modifiers/saved_mod/edit',
    body: { modifierName: 'Saved Mod', addBonus: '1', modifierType: 'body', notes: 'A curator note.' },
    to: '/admin/freestyle/modifiers', message: 'modifierSaved' },
  { name: 'delete consecutive-kicks record', path: `/admin/freestyle/consecutive-records/${CONSECUTIVE_ID}/delete`,
    to: '/admin/freestyle/consecutive-records', message: 'recordDeleted' },
  { name: 'remove glossary term', path: '/admin/freestyle/glossary/removable_term/remove',
    to: '/admin/freestyle/glossary', message: 'termRemoved' },
];

describe('freestyle curator actions report that they took', () => {
  it.each(ACTIONS)('$name shows its success message on the page it returns to, once', async ({ path, body, to, message }) => {
    const { to: landedAt, landed, plain } = await actAndLand(path, body);
    expect(landedAt).toBe(to);
    expect(landed).toEqual([MESSAGES[message]]);
    expect(plain).toEqual([]);
  });

  // Defect caught: a modifier edit that changed nothing claims a save, so the
  // message stops meaning that something was written.
  it('a modifier submit that changes nothing returns with no success message', async () => {
    const { to, landed } = await actAndLand('/admin/freestyle/modifiers/saved_mod/edit',
      { modifierName: 'Saved Mod', addBonus: '1', modifierType: 'body', notes: 'A curator note.' });
    expect(to).toBe('/admin/freestyle/modifiers');
    expect(landed).toEqual([]);
  });

  // Defect caught: a curator's own double-submitted attach, which changed
  // nothing, claims "attached" again, or draws a refusal or a notice for a link
  // their first submit made.
  it("a curator's own repeated attach returns with no message", async () => {
    const res = await post(`/admin/freestyle/tricks/${TRICK}/sources`, { sourceId: SOURCE_ID });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(EDIT);
    expect(flashCookieOf(res)).toBeUndefined();
    const landed = await get(EDIT, admin());
    expect(landed.status).toBe(200);
    expect(landed.text).not.toMatch(/form-success-banner|form-notice|form-error-banner/);
  });
});
