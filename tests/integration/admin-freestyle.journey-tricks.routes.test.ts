/**
 * An administrator's whole journeys through the trick editor, from the
 * dashboard to what a signed-out visitor then reads: correcting a published
 * trick, curating its other names, citing a newly registered source and adding
 * a modifier link, and hiding a trick that other records still need. Each one
 * goes through the links and forms the pages serve, makes the mistake a curator
 * realistically makes, sends the good form twice, and reads the audit trail.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertFreestyleTrick,
  insertFreestyleTrickAlias,
  insertFreestyleTrickModifier,
  insertMember,
} from '../fixtures/factories';
import { seedStagedFamilies } from '../fixtures/stagedFamilies';
import { Browser, formsOn, theForm } from '../fixtures/formBrowser';
import {
  DASHBOARD, audited, follow, linksOf, refusals, rowsWith, shown, successes, theAudit, untick, wordsOf,
} from './admin-freestyle.journey-kit';

const { dbPath } = setTestEnv('4861');

let app: ReturnType<Awaited<ReturnType<typeof importApp>>>;
let db: BetterSqlite3.Database;

const ADMIN = { id: 'aaaaaaaa-0000-0000-0000-000000004861' };
const MEMBER = { id: 'bbbbbbbb-0000-0000-0000-000000004861' };

const TRICKS = '/admin/freestyle/tricks';
const editHref = (slug: string) => `${TRICKS}/${slug}/edit`;
const pageHref = (slug: string) => `/freestyle/tricks/${slug}`;

const FOUR_ADD = 'CLIP > OP IN [DEX] > OP OUT [DEX] > SAME CLIP [XBD] [DEL]';
const FIVE_ADD = 'CLIP > SPIN [BOD] > OP IN [DEX] > OP OUT [DEX] > SAME CLIP [XBD] [DEL]';

const curator = () => new Browser(app).signedInAs(ADMIN, 'admin');
const member = () => new Browser(app).signedInAs(MEMBER);
const visitor = () => new Browser(app);

const trickRow = (slug: string) =>
  db.prepare('SELECT * FROM freestyle_tricks WHERE slug = ?').get(slug) as Record<string, unknown>;
const aliasRow = (slug: string) =>
  db.prepare('SELECT * FROM freestyle_trick_aliases WHERE alias_slug = ?').get(slug) as Record<string, unknown> | undefined;

/** The tricks a visitor's search for these words finds, by their page address. */
const found = async (words: string): Promise<string[]> => {
  const page = await visitor().visit(`/freestyle/search?q=${encodeURIComponent(words)}`);
  expect(page.status).toBe(200);
  return linksOf(page.html).filter((h) => h.startsWith('/freestyle/tricks/'));
};

/** From the dashboard to one trick's edit page, by searching for its name. */
async function openTrick(browser: Browser, name: string, slug: string) {
  const list = await follow(browser, await browser.visit(DASHBOARD), TRICKS);
  expect(list.html).toContain('name="q"');
  const results = await browser.visit(`${TRICKS}?q=${encodeURIComponent(name)}`);
  return follow(browser, results, editHref(slug));
}

beforeAll(async () => {
  db = createTestDb(dbPath);
  seedStagedFamilies(db);
  insertMember(db, { id: ADMIN.id, slug: 'journey_admin', display_name: 'Journey Admin', login_email: 'journey-admin@example.com', is_admin: 1 });
  insertMember(db, { id: MEMBER.id, slug: 'journey_member', display_name: 'Journey Member', login_email: 'journey-member@example.com' });
  insertFreestyleTrick(db, { slug: 'whirl', canonical_name: 'whirl', adds: '3', trick_family: 'whirl', category: 'dex' });
  insertFreestyleTrick(db, { slug: 'swirl', canonical_name: 'swirl', adds: '3', trick_family: 'swirl', category: 'dex' });
  const compound = { adds: '4', trick_family: 'whirl', base_trick: 'whirl', category: 'compound', review_status: 'expert_reviewed' } as const;
  insertFreestyleTrick(db, {
    ...compound, slug: 'quorvex', canonical_name: 'quorvex', operational_notation: FOUR_ADD,
    description: 'The bag circles the leg twice.', sort_order: 40,
  });
  insertFreestyleTrick(db, { ...compound, slug: 'zelmark', canonical_name: 'zelmark' });
  insertFreestyleTrick(db, { ...compound, slug: 'dremvane', canonical_name: 'dremvane' });
  insertFreestyleTrick(db, { ...compound, slug: 'hollick', canonical_name: 'hollick' });
  insertFreestyleTrickAlias(db, 'old_hollick', 'hollick', 'Old Hollick');
  insertFreestyleTrick(db, { ...compound, slug: 'hollick_child', canonical_name: 'hollick child', base_trick: 'hollick' });
  insertFreestyleTrickModifier(db, { slug: 'ducking', modifier_name: 'ducking', add_bonus: 1, modifier_type: 'body' });
  app = (await importApp())();
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

describe('correcting a published trick', () => {
  // Defect caught: a curator's correction is refused without keeping their work,
  // is lost, doubled or unattributed, or never reaches the page a visitor reads.
  it('goes from the dashboard to the trick page a visitor reads, through a refused ADD', async () => {
    expect((await visitor().visit(editHref('quorvex'))).path).toBe('/login');
    expect((await member().visit(editHref('quorvex'))).status).toBe(403);

    const browser = curator();
    const [nothing, readRows] = await audited(db, async () => {
      const list = await follow(browser, await browser.visit(DASHBOARD), TRICKS);
      expect(rowsWith(list.html, 'quorvex')[0]).toContain('4');
      return browser.visit(`${TRICKS}?q=no-such-trick-name`);
    });
    expect(nothing.html).toContain('empty-state');
    expect(linksOf(nothing.html)).not.toContain(editHref('quorvex'));
    expect(readRows).toEqual([]);

    const edit = await openTrick(browser, 'quorvex', 'quorvex');
    const before = trickRow('quorvex');
    const corrections = { adds: '5', description: 'A spin, then the bag circles the leg twice.' };

    // The realistic slip: raising the ADD and forgetting the notation's brackets.
    const [refused, refusedRows] = await audited(db, () =>
      browser.submit(theForm(edit, editHref('quorvex')), corrections));
    expect(refused.status).toBe(422);
    expect(refused.html).toContain('form-field-error');
    const kept = theForm(refused, editHref('quorvex'));
    expect(shown(kept, 'adds')).toBe('5');
    expect(shown(kept, 'description')).toBe(corrections.description);
    expect(refusedRows).toEqual([]);
    expect(trickRow('quorvex')).toEqual(before);
    expect(wordsOf((await visitor().visit(pageHref('quorvex'))).html)).toContain('4 ADD');

    // The refused page takes the one missing correction and saves.
    const [saved, savedRows] = await audited(db, () => browser.submit(kept, { executionNotation: FIVE_ADD }));
    expect(saved.first.status).toBe(303);
    expect(successes(saved)).toHaveLength(1);
    const audit = theAudit(savedRows, 'freestyle.trick.updated', 'quorvex', ADMIN.id);
    expect(audit.changes).toEqual({
      adds: { before: '4', after: '5' },
      operational_notation: { before: FOUR_ADD, after: FIVE_ADD },
      description: { before: 'The bag circles the leg twice.', after: corrections.description },
    });
    // Everything the curator did not touch is as it was.
    const after = trickRow('quorvex');
    for (const column of ['canonical_name', 'base_trick', 'trick_family', 'category', 'review_status', 'is_active', 'sort_order']) {
      expect(after[column], column).toEqual(before[column]);
    }

    const [again, againRows] = await audited(db, () => browser.submit(kept, { executionNotation: FIVE_ADD }));
    expect(again.status).toBe(200);
    expect(againRows).toEqual([]);

    const reader = visitor();
    const page = await reader.visit(pageHref('quorvex'));
    expect(page.status).toBe(200);
    expect(wordsOf(page.html)).toContain('5 ADD');
    expect(wordsOf(page.html)).toContain(corrections.description);
    expect(wordsOf(page.html)).not.toContain('4 ADD');
    expect(linksOf((await reader.visit('/freestyle/tricks/5')).html)).toContain(pageHref('quorvex'));
    expect(linksOf((await reader.visit('/freestyle/tricks/4')).html)).not.toContain(pageHref('quorvex'));
  });
});

describe('curating the other names of a trick', () => {
  // Defect caught: a name a curator adds, hides or removes keeps finding the
  // trick when it should not, or stops finding it when it should.
  it('adds a name, holds it back for search only, then removes it, as a visitor sees each time', async () => {
    const browser = curator();
    const edit = await openTrick(browser, 'zelmark', 'zelmark');
    const before = trickRow('zelmark');
    const add = theForm(edit, `${TRICKS}/zelmark/aliases`);

    // The slip: a name that is already another trick's own.
    const [refused, refusedRows] = await audited(db, () => browser.submit(add, { aliasText: 'Swirl' }));
    expect(refused.status).toBe(422);
    expect(refusedRows).toEqual([]);
    const kept = theForm(refused, `${TRICKS}/zelmark/aliases`);
    expect(shown(kept, 'aliasText')).toBe('Swirl');

    const [added, addedRows] = await audited(db, () =>
      browser.submit(kept, { aliasText: 'Vintrel Loop', aliasType: 'common' }));
    expect(successes(added)).toHaveLength(1);
    expect(theAudit(addedRows, 'freestyle.trick_alias.created', 'vintrel_loop', ADMIN.id))
      .toMatchObject({ trickSlug: 'zelmark', aliasText: 'Vintrel Loop' });
    const [, twice] = await audited(db, () => browser.submit(kept, { aliasText: 'Vintrel Loop', aliasType: 'common' }));
    expect(twice).toEqual([]);

    expect(await found('vintrel loop')).toContain(pageHref('zelmark'));
    expect(wordsOf((await visitor().visit(pageHref('zelmark'))).html)).toContain('Vintrel Loop');

    // Held back: search still finds the trick, and no page shows the name.
    const own = untick(theForm(await browser.visit(editHref('zelmark')), `${TRICKS}/zelmark/aliases/vintrel_loop`), 'aliasDisplay');
    const [held, heldRows] = await audited(db, () => browser.submit(own, {
      divergenceReason: 'Only one player ever used it, so it is kept for search.',
    }));
    expect(successes(held)).toHaveLength(1);
    theAudit(heldRows, 'freestyle.trick_alias.updated', 'vintrel_loop', ADMIN.id);
    expect(aliasRow('vintrel_loop')).toMatchObject({ alias_display: 0, trick_slug: 'zelmark' });
    expect(await found('vintrel loop')).toContain(pageHref('zelmark'));
    expect(wordsOf((await visitor().visit(pageHref('zelmark'))).html)).not.toContain('Vintrel Loop');

    const remove = theForm(await browser.visit(editHref('zelmark')), `${TRICKS}/zelmark/aliases/vintrel_loop/delete`);
    const [removed, removedRows] = await audited(db, () => browser.submit(remove));
    expect(successes(removed)).toHaveLength(1);
    const gone = theAudit(removedRows, 'freestyle.trick_alias.deleted', 'vintrel_loop', ADMIN.id);
    expect(JSON.stringify(gone)).toContain('Vintrel Loop');
    const [, removedTwice] = await audited(db, () => browser.submit(remove));
    expect(removedTwice).toEqual([]);
    expect(aliasRow('vintrel_loop')).toBeUndefined();
    expect(await found('vintrel loop')).not.toContain(pageHref('zelmark'));

    // Curating names never rewrote the trick itself.
    expect(trickRow('zelmark')).toEqual(before);
  });
});

describe('citing a newly registered source, and linking a modifier', () => {
  // Defect caught: a source registered without the date it was read, or one that
  // cannot be attached to the trick it was registered for, or an attachment the
  // trail cannot give back once it is detached.
  it('registers the source, attaches it and a modifier to a trick, and takes both off again', async () => {
    const browser = curator();
    const SOURCES = '/admin/freestyle/sources';
    expect((await member().visit(SOURCES)).status).toBe(403);
    const registry = await follow(browser, await browser.visit(DASHBOARD), SOURCES);
    const source = { id: 'velt-archive', sourceType: 'curated', sourceLabel: 'Velt Archive' };

    const register = theForm(registry, SOURCES);
    // The slip: a date without a time, as a person writes it.
    const [refused, refusedRows] = await audited(db, () =>
      browser.submit(register, { ...source, retrievedAt: '2026-05-01' }));
    expect(refused.status).toBe(422);
    expect(refusals(refused)).toHaveLength(1);
    expect(refusedRows).toEqual([]);
    const kept = theForm(refused, SOURCES);
    expect(shown(kept, 'id')).toBe('velt-archive');
    expect(shown(kept, 'sourceLabel')).toBe('Velt Archive');

    const good = { retrievedAt: '2026-05-01T00:00:00.000Z' };
    const [created, createdRows] = await audited(db, () => browser.submit(kept, good));
    expect(successes(created)).toHaveLength(1);
    theAudit(createdRows, 'freestyle.trick_source.created', 'velt-archive', ADMIN.id);
    expect(rowsWith(created.html, 'velt-archive', 'Velt Archive', '2026-05-01')).toHaveLength(1);
    const [, twice] = await audited(db, () => browser.submit(kept, good));
    expect(twice).toEqual([]);
    expect(rowsWith((await browser.visit(SOURCES)).html, 'velt-archive')).toHaveLength(1);

    const edit = await openTrick(browser, 'dremvane', 'dremvane');
    const before = trickRow('dremvane');
    const attach = theForm(edit, `${TRICKS}/dremvane/sources`);
    const citation = { sourceId: 'velt-archive', externalUrl: 'https://example.org/velt/dremvane', assertedAdds: '4' };
    const [attached, attachedRows] = await audited(db, () => browser.submit(attach, citation));
    expect(successes(attached)).toHaveLength(1);
    expect(attachedRows.map((r) => r.action_type)).toEqual(['freestyle.trick_source_link.created']);
    expect(wordsOf(attached.html)).toContain('Velt Archive');
    const [, attachedTwice] = await audited(db, () => browser.submit(attach, citation));
    expect(attachedTwice).toEqual([]);

    const link = theForm(attached, `${TRICKS}/dremvane/modifiers`);
    const [linked, linkedRows] = await audited(db, () => browser.submit(link, { modifierSlug: 'ducking', applyOrder: '1' }));
    expect(successes(linked)).toHaveLength(1);
    expect(linkedRows.map((r) => r.action_type)).toEqual(['freestyle.trick_modifier_link.created']);
    // A visitor's browse by modifier now lists the trick under it.
    const byModifier = () => visitor().visit('/freestyle/tricks?view=modifier');
    expect(linksOf((await byModifier()).html)).toContain(pageHref('dremvane'));

    const unlink = theForm(await browser.visit(editHref('dremvane')), `${TRICKS}/dremvane/modifiers/ducking/1/delete`);
    const [, unlinkedRows] = await audited(db, () => browser.submit(unlink));
    expect(unlinkedRows.map((r) => r.action_type)).toEqual(['freestyle.trick_modifier_link.deleted']);
    expect(linksOf((await byModifier()).html)).not.toContain(pageHref('dremvane'));

    const detach = theForm(await browser.visit(editHref('dremvane')), `${TRICKS}/dremvane/sources/velt-archive/delete`);
    const [detached, detachedRows] = await audited(db, () => browser.submit(detach));
    expect(successes(detached)).toHaveLength(1);
    expect(detachedRows.map((r) => r.action_type)).toEqual(['freestyle.trick_source_link.deleted']);
    // The removal keeps what was removed.
    expect(detachedRows[0].metadata_json).toContain('https://example.org/velt/dremvane');
    // The trick no longer cites it, so there is nothing left to detach.
    expect(formsOn((await browser.visit(editHref('dremvane'))).html).map((f) => f.action))
      .not.toContain(`${TRICKS}/dremvane/sources/velt-archive/delete`);
    // The registered source itself stays, ready to be cited again.
    expect(rowsWith((await browser.visit(SOURCES)).html, 'velt-archive')).toHaveLength(1);
    expect(trickRow('dremvane')).toEqual(before);
  });
});

describe('hiding a trick that other records still need', () => {
  // Defect caught: a hidden trick leaves names, links or tricks pointing at a
  // page that is gone, or the refusal gives the curator no way to clear them.
  it('is refused with a link to each record in the way, and hides the trick once they are cleared', async () => {
    const browser = curator();
    const edit = await openTrick(browser, 'hollick', 'hollick');
    const [refused, refusedRows] = await audited(db, () =>
      browser.submit(untick(theForm(edit, editHref('hollick')), 'isActive')));
    expect(refused.status).toBe(422);
    expect(refusedRows).toEqual([]);
    expect(trickRow('hollick').is_active).toBe(1);
    expect(linksOf(refused.html)).toContain('#trick-aliases');
    expect(refused.html).toContain('id="trick-aliases"');
    expect((await visitor().visit(pageHref('hollick'))).status).toBe(200);

    // Clear each record through the link and the control the refusal leads to.
    const child = await follow(browser, refused, editHref('hollick_child'));
    const [, childRows] = await audited(db, () =>
      browser.submit(theForm(child, editHref('hollick_child')), { baseTrick: 'whirl' }));
    expect(theAudit(childRows, 'freestyle.trick.updated', 'hollick_child', ADMIN.id).changes)
      .toEqual({ base_trick: { before: 'hollick', after: 'whirl' } });
    const [unnamed, aliasRows] = await audited(db, () =>
      browser.submit(theForm(refused, `${TRICKS}/hollick/aliases/old_hollick/delete`)));
    theAudit(aliasRows, 'freestyle.trick_alias.deleted', 'old_hollick', ADMIN.id);

    const [hidden, hiddenRows] = await audited(db, () =>
      browser.submit(untick(theForm(unnamed, editHref('hollick')), 'isActive')));
    expect(successes(hidden)).toHaveLength(1);
    expect(theAudit(hiddenRows, 'freestyle.trick.updated', 'hollick', ADMIN.id).changes)
      .toEqual({ is_active: { before: 1, after: 0 } });

    expect((await visitor().visit(pageHref('hollick'))).status).toBe(404);
    expect(await found('hollick')).not.toContain(pageHref('hollick'));
    expect(await found('hollick child')).toContain(pageHref('hollick_child'));

    // The curator still finds it, among the inactive rows, and can bring it back.
    const inactive = await browser.visit(`${TRICKS}?active=inactive`);
    const held = await follow(browser, inactive, editHref('hollick'));
    const [, backRows] = await audited(db, () =>
      browser.submit(theForm(held, editHref('hollick')), { isActive: 'on' }));
    expect(theAudit(backRows, 'freestyle.trick.updated', 'hollick', ADMIN.id).changes)
      .toEqual({ is_active: { before: 0, after: 1 } });
    expect((await visitor().visit(pageHref('hollick'))).status).toBe(200);
  });
});
