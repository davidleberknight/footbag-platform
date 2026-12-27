/**
 * An administrator's whole journeys through the editors that hold the freestyle
 * vocabulary, from the dashboard to what a signed-out visitor then reads: a
 * modifier created, used, revalued and its tricks corrected; an operator; a
 * family; a set; and a glossary term from its addition to its removal. Each one
 * goes through the links and forms the pages serve, makes the mistake a curator
 * realistically makes, sends the good form twice, and reads the audit trail.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertFreestyleGlossaryTerm, insertFreestyleTrick, insertMember } from '../fixtures/factories';
import { seedStagedFamilies } from '../fixtures/stagedFamilies';
import { seedStagedOperatorsAndModifiers } from '../fixtures/stagedOperators';
import { seedStagedSets } from '../fixtures/stagedSets';
import { Browser, theForm, type Page } from '../fixtures/formBrowser';
import {
  DASHBOARD, audited, follow, linksOf, refusals, rowsWith, shown, successes, theAudit, wordsOf,
} from './admin-freestyle.journey-kit';

const { dbPath } = setTestEnv('4862');

let app: ReturnType<Awaited<ReturnType<typeof importApp>>>;
let db: BetterSqlite3.Database;

const ADMIN = { id: 'aaaaaaaa-0000-0000-0000-000000004862' };
const MEMBER = { id: 'bbbbbbbb-0000-0000-0000-000000004862' };

const curator = () => new Browser(app).signedInAs(ADMIN, 'admin');
const visit = (path: string): Promise<Page> => new Browser(app).visit(path);

/** The list page the dashboard links to, once a member and a visitor are turned away. */
async function openList(browser: Browser, href: string): Promise<Page> {
  expect((await visit(href)).path).toBe('/login');
  expect((await new Browser(app).signedInAs(MEMBER).visit(href)).status).toBe(403);
  return follow(browser, await browser.visit(DASHBOARD), href);
}

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN.id, slug: 'vocab_admin', display_name: 'Vocab Admin', login_email: 'vocab-admin@example.com', is_admin: 1 });
  insertMember(db, { id: MEMBER.id, slug: 'vocab_member', display_name: 'Vocab Member', login_email: 'vocab-member@example.com' });
  seedStagedFamilies(db);
  seedStagedOperatorsAndModifiers(db);
  seedStagedSets(db);
  insertFreestyleTrick(db, { slug: 'whirl', canonical_name: 'whirl', adds: '3', base_trick: 'whirl', trick_family: 'whirl', category: 'dex' });
  insertFreestyleTrick(db, { slug: 'swirl', canonical_name: 'swirl', adds: '3', base_trick: 'swirl', trick_family: 'swirl', category: 'dex' });
  insertFreestyleTrick(db, {
    slug: 'brindlecap', canonical_name: 'brindlecap', adds: '4', base_trick: 'whirl', trick_family: 'whirl',
    category: 'compound', review_status: 'expert_reviewed',
  });
  // The browse by family shows a family once three of its tricks are published.
  for (const family of ['whirl', 'swirl']) {
    for (const n of ['one', 'two', 'three']) {
      insertFreestyleTrick(db, {
        slug: `${family}_${n}`, canonical_name: `${family} ${n}`, adds: '4', base_trick: family, trick_family: family,
        category: 'compound', review_status: 'expert_reviewed',
      });
    }
  }
  insertFreestyleGlossaryTerm(db, { slug: 'quiet-landing', term: 'Quiet Landing' });
  app = (await importApp())();
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

describe('a new modifier, from its creation to the tricks that carry it', () => {
  // Defect caught: a modifier's ADD changes with no warning of the tricks it
  // leaves wrong, rewrites a trick's own ADD, or cannot be used once created.
  it('is created, linked to a trick, revalued after a warning, and the listed trick is corrected', async () => {
    const MODIFIERS = '/admin/freestyle/modifiers';
    const EDIT = `${MODIFIERS}/zolving/edit`;
    const TRICK_EDIT = '/admin/freestyle/tricks/brindlecap/edit';
    const browser = curator();
    const list = await openList(browser, MODIFIERS);

    // The slip: a word the notation already reserves for a surface.
    const typed = { slug: 'toe', modifierName: 'Zolving', addBonus: '1', modifierType: 'body', beginnerNote: 'Turn as the bag rises.' };
    const [refused, refusedRows] = await audited(db, () => browser.submit(theForm(list, MODIFIERS), typed));
    expect(refused.status).toBe(422);
    expect(refusals(refused)).toHaveLength(1);
    expect(refusedRows).toEqual([]);
    const kept = theForm(refused, MODIFIERS);
    expect(shown(kept, 'modifierName')).toBe('Zolving');
    expect(shown(kept, 'beginnerNote')).toBe(typed.beginnerNote);

    const [created, createdRows] = await audited(db, () => browser.submit(kept, { slug: 'zolving' }));
    expect(successes(created)).toHaveLength(1);
    theAudit(createdRows, 'freestyle.modifier.created', 'zolving', ADMIN.id);
    expect(db.prepare("SELECT add_bonus, add_bonus_rotational FROM freestyle_trick_modifiers WHERE slug = 'zolving'").get())
      .toEqual({ add_bonus: 1, add_bonus_rotational: 1 });
    const [, createdTwice] = await audited(db, () => browser.submit(kept, { slug: 'zolving' }));
    expect(createdTwice).toEqual([]);
    expect(linksOf((await browser.visit(MODIFIERS)).html).filter((h) => h === EDIT)).toHaveLength(1);

    // The trick editor offers it at once.
    const link = theForm(await browser.visit(TRICK_EDIT), '/admin/freestyle/tricks/brindlecap/modifiers');
    await browser.submit(link, { modifierSlug: 'zolving', applyOrder: '1' });
    const MODIFIER_PAGE = '/freestyle/modifier/zolving';
    const trickPage = await visit('/freestyle/tricks/brindlecap');
    expect(linksOf(trickPage.html)).toContain(MODIFIER_PAGE);
    expect(linksOf((await visit(MODIFIER_PAGE)).html)).toContain('/freestyle/tricks/brindlecap');

    // Given a browse section of its own, it is one a visitor can browse by.
    const browse = '/freestyle/tricks?view=modifier&modifier=zolving';
    expect((await visit(browse)).status).toBe(404);
    const place = theForm(await follow(browser, await browser.visit(MODIFIERS), EDIT), EDIT);
    const [, placedRows] = await audited(db, () => browser.submit(place, { browseFullSection: '1' }));
    expect(theAudit(placedRows, 'freestyle.modifier.updated', 'zolving', ADMIN.id).changes)
      .toEqual({ browse_full_section: { before: 0, after: 1 } });
    expect(linksOf((await visit(browse)).html)).toContain('/freestyle/tricks/brindlecap');

    // Raising its ADD warns first, naming the trick it would leave wrong.
    const edit = await follow(browser, await browser.visit(MODIFIERS), EDIT);
    const [warned, warnedRows] = await audited(db, () => browser.submit(theForm(edit, EDIT), { addBonus: '2' }));
    expect(warned.status).toBe(200);
    expect(warnedRows).toEqual([]);
    expect(rowsWith(warned.html, 'brindlecap')).toEqual(['brindlecap 4 5']);
    expect(linksOf(warned.html)).toContain(TRICK_EDIT);
    expect(db.prepare("SELECT add_bonus FROM freestyle_trick_modifiers WHERE slug = 'zolving'").get()).toEqual({ add_bonus: 1 });

    const confirm = theForm(warned, EDIT, { confirm: '1' });
    const [saved, savedRows] = await audited(db, () => browser.submit(confirm));
    expect(successes(saved)).toHaveLength(1);
    expect(theAudit(savedRows, 'freestyle.modifier.updated', 'zolving', ADMIN.id).changes)
      .toMatchObject({ add_bonus: { before: 1, after: 2 } });
    expect(db.prepare("SELECT add_bonus, add_bonus_rotational, beginner_note FROM freestyle_trick_modifiers WHERE slug = 'zolving'").get())
      .toEqual({ add_bonus: 2, add_bonus_rotational: 2, beginner_note: typed.beginnerNote });
    const [, savedTwice] = await audited(db, () => browser.submit(confirm));
    expect(savedTwice).toEqual([]);
    // The trick's own ADD is the curator's to correct, and was not touched.
    expect(db.prepare("SELECT adds FROM freestyle_tricks WHERE slug = 'brindlecap'").get()).toEqual({ adds: '4' });

    const trick = await follow(browser, warned, TRICK_EDIT);
    const [, trickRows] = await audited(db, () => browser.submit(theForm(trick, TRICK_EDIT), { adds: '5' }));
    expect(theAudit(trickRows, 'freestyle.trick.updated', 'brindlecap', ADMIN.id).changes)
      .toEqual({ adds: { before: '4', after: '5' } });
    expect(wordsOf((await visit('/freestyle/tricks/brindlecap')).html)).toContain('5 ADD');
  });
});

describe('an operator, from its addition to its page', () => {
  // Defect caught: an operator added or edited here never reaches the operators
  // page a visitor reads, or its trail loses what it said before.
  it('is added to a group on the operators page, then redefined', async () => {
    const OPERATORS = '/admin/freestyle/operators';
    const browser = curator();
    const list = await openList(browser, OPERATORS);
    const add = theForm(await follow(browser, list, `${OPERATORS}/new`), OPERATORS);
    const group = add.fields.find((f) => f.name === 'pageGroup')!.offered.find((v) => v !== '')!;

    // The slip: a group chosen with no position in it.
    const first = 'The body turns away from the bag before contact.';
    const typed = { slug: 'fennering', name: 'Fennering', kind: 'body', definition: first, pageGroup: group };
    const [refused, refusedRows] = await audited(db, () => browser.submit(add, typed));
    expect(refused.status).toBe(422);
    expect(refusedRows).toEqual([]);
    const kept = theForm(refused, OPERATORS);
    expect(shown(kept, 'definition')).toBe(first);
    expect(shown(kept, 'pageGroup')).toBe(group);

    const [added, addedRows] = await audited(db, () => browser.submit(kept, { pageOrder: '900' }));
    expect(added.path).toBe(`${OPERATORS}/fennering/edit`);
    expect(successes(added)).toHaveLength(1);
    theAudit(addedRows, 'freestyle.operator.created', 'fennering', ADMIN.id);
    const [, addedTwice] = await audited(db, () => browser.submit(kept, { pageOrder: '900' }));
    expect(addedTwice).toEqual([]);
    expect((await visit('/freestyle/operators')).html.match(/id="operator-fennering"/g)).toHaveLength(1);

    const second = 'The body turns toward the bag before contact.';
    const edit = await follow(browser, await browser.visit(OPERATORS), `${OPERATORS}/fennering/edit`);
    const change = theForm(edit, `${OPERATORS}/fennering/edit`);
    const [saved, savedRows] = await audited(db, () => browser.submit(change, { definition: second }));
    expect(successes(saved)).toHaveLength(1);
    expect(theAudit(savedRows, 'freestyle.operator.updated', 'fennering', ADMIN.id).changes)
      .toEqual({ definition: { before: first, after: second } });
    const [, savedTwice] = await audited(db, () => browser.submit(change, { definition: second }));
    expect(savedTwice).toEqual([]);

    const operators = await visit('/freestyle/operators');
    expect(wordsOf(operators.html)).toContain(second);
    expect(wordsOf(operators.html)).not.toContain(first);
  });
});

describe('a family, from its edit form to its page and its place in the browse', () => {
  // Defect caught: an edited family keeps its old text or place for visitors, or
  // a slip in its related families costs the curator the rest of the form.
  it('is reworded and moved ahead of another family, after a refused self-reference', async () => {
    const FAMILIES = '/admin/freestyle/families';
    const EDIT = `${FAMILIES}/swirl/edit`;
    const browser = curator();
    const edit = await follow(browser, await openList(browser, FAMILIES), EDIT);
    const form = theForm(edit, EDIT);
    const before = db.prepare("SELECT hook, sort_order FROM freestyle_families WHERE slug = 'swirl'")
      .get() as { hook: string | null; sort_order: number };
    const whirl = db.prepare("SELECT sort_order FROM freestyle_families WHERE slug = 'whirl'").get() as { sort_order: number };
    // The browse opens on its first family and links the other, so the one linked
    // is the one that comes second.
    const second = async () => linksOf((await visit('/freestyle/tricks?view=family')).html)
      .map((h) => h.match(/view=family&family=(whirl|swirl)$/)?.[1]).filter(Boolean);
    expect(before.sort_order).toBeGreaterThan(whirl.sort_order);
    expect(await second()).toEqual(['swirl']);
    const target = whirl.sort_order - 1;

    const hook = 'Circles drawn around the leg from the inside.';
    const changes = { hook, sortOrder: String(target) };
    const [refused, refusedRows] = await audited(db, () =>
      browser.submit(form, { ...changes, relatedFamilySlugs: 'swirl' }));
    expect(refused.status).toBe(422);
    expect(refusedRows).toEqual([]);
    const kept = theForm(refused, EDIT);
    expect(shown(kept, 'hook')).toBe(hook);

    const related = shown(form, 'relatedFamilySlugs');
    const [saved, savedRows] = await audited(db, () => browser.submit(kept, { relatedFamilySlugs: related }));
    expect(successes(saved)).toHaveLength(1);
    expect(theAudit(savedRows, 'freestyle.family.updated', 'swirl', ADMIN.id).changes).toEqual({
      hook: { before: before.hook, after: hook },
      sort_order: { before: before.sort_order, after: target },
    });
    const [, twice] = await audited(db, () => browser.submit(kept, { relatedFamilySlugs: related }));
    expect(twice).toEqual([]);

    expect(wordsOf((await visit('/freestyle/families/swirl')).html)).toContain(hook);
    expect(await second()).toEqual(['whirl']);
  });
});

describe('a set, from its creation to its page, list entry and address in the sitemap', () => {
  // Defect caught: a new set is half published (a page with no list entry, or an
  // entry with no page), or one held back disappears altogether.
  it('is created with a related set, edited to have no formula, and then held off the list', async () => {
    const SETS = '/admin/freestyle/sets';
    const EDIT = `${SETS}/marrowing/edit`;
    const PAGE = '/freestyle/sets/marrowing';
    const browser = curator();
    const create = theForm(await follow(browser, await openList(browser, SETS), `${SETS}/new`), SETS);
    expect((await visit(PAGE)).status).toBe(404);

    // The slip: a related set that does not exist.
    const setGroup = create.fields.find((f) => f.name === 'setGroup')!.offered.find((v) => v !== '')!;
    const typed = {
      slug: 'marrowing', displayName: 'Marrowing', setGroup, formula: 'CLIP > OP OUT [DEX] >',
      explanation: 'A set that leaves the clipper on the far side.', relatedSets: 'pixxie',
    };
    const [refused, refusedRows] = await audited(db, () => browser.submit(create, typed));
    expect(refused.status).toBe(422);
    expect(refusedRows).toEqual([]);
    expect((await visit(PAGE)).status).toBe(404);
    const kept = theForm(refused, SETS);
    expect(shown(kept, 'explanation')).toBe(typed.explanation);

    const right = { relatedSets: 'pixie | The Pixie set' };
    const [created, createdRows] = await audited(db, () => browser.submit(kept, right));
    expect(created.path, refusals(created).join(' ')).toBe(EDIT);
    expect(successes(created)).toHaveLength(1);
    theAudit(createdRows, 'freestyle.set.created', 'marrowing', ADMIN.id);
    const [, createdTwice] = await audited(db, () => browser.submit(kept, right));
    expect(createdTwice).toEqual([]);

    const page = await visit(PAGE);
    expect(page.status).toBe(200);
    expect(wordsOf(page.html)).toContain('CLIP > OP OUT [DEX] >');
    expect(wordsOf(page.html)).toContain(typed.explanation);
    expect(wordsOf(page.html)).toContain('The Pixie set');
    const listed = async () => linksOf((await visit('/freestyle/sets')).html).filter((h) => h === PAGE).length;
    expect(await listed()).toBe(1);
    expect((await visit('/sitemap.xml')).html).toContain(`${PAGE}<`);

    const edit = await follow(browser, await browser.visit(SETS), EDIT);
    const [, clearedRows] = await audited(db, () => browser.submit(theForm(edit, EDIT), { formula: '' }));
    expect(theAudit(clearedRows, 'freestyle.set.updated', 'marrowing', ADMIN.id).changes)
      .toEqual({ formula: { before: typed.formula, after: '' } });
    expect(wordsOf((await visit(PAGE)).html)).not.toContain('CLIP > OP OUT [DEX] >');

    const [, heldRows] = await audited(db, async () =>
      browser.submit(theForm(await browser.visit(EDIT), EDIT), { heldFromList: '1' }));
    expect(theAudit(heldRows, 'freestyle.set.updated', 'marrowing', ADMIN.id).changes)
      .toEqual({ held_from_list: { before: false, after: true } });
    expect(await listed()).toBe(0);
    expect((await visit(PAGE)).status).toBe(200);
  });
});

describe('a glossary term, from its addition to its removal', () => {
  // Defect caught: a term a curator adds, corrects or removes is not what the
  // glossary shows, or a removal leaves nothing to restore it from.
  it('is added, corrected and removed, with the glossary following each time', async () => {
    const GLOSSARY = '/admin/freestyle/glossary';
    const EDIT = `${GLOSSARY}/hush-catch/edit`;
    const browser = curator();
    const add = theForm(await follow(browser, await openList(browser, GLOSSARY), `${GLOSSARY}/new`), GLOSSARY);

    // The slip: a deeper link with no label.
    const first = 'A catch made with no sound.';
    const typed = {
      slug: 'hush-catch', term: 'Hush Catch', definition: first, aliases: 'silent catch', moreHref: '/freestyle/concepts',
    };
    const [refused, refusedRows] = await audited(db, () => browser.submit(add, typed));
    expect(refused.status).toBe(422);
    expect(refusedRows).toEqual([]);
    const kept = theForm(refused, GLOSSARY);
    expect(shown(kept, 'definition')).toBe(first);
    expect(shown(kept, 'aliases')).toBe('silent catch');

    const label = { moreLabel: 'Read about catches' };
    const [added, addedRows] = await audited(db, () => browser.submit(kept, label));
    expect(added.path).toBe(EDIT);
    expect(successes(added)).toHaveLength(1);
    theAudit(addedRows, 'freestyle.glossary_term.created', 'hush-catch', ADMIN.id);
    const [, addedTwice] = await audited(db, () => browser.submit(kept, label));
    expect(addedTwice).toEqual([]);

    const glossary = () => visit('/freestyle/glossary');
    const shownAt = async () => (await glossary()).html.match(/id="term-hush-catch"/g)?.length ?? 0;
    expect(await shownAt()).toBe(1);
    expect(wordsOf((await glossary()).html)).toContain(first);
    expect(wordsOf((await glossary()).html)).toContain(label.moreLabel);
    // Alphabetical: H before Q, whichever was stored first.
    const html = (await glossary()).html;
    expect(html.indexOf('id="term-hush-catch"')).toBeLessThan(html.indexOf('id="term-quiet-landing"'));

    const second = 'A catch so soft that nobody hears it.';
    const edit = await follow(browser, await browser.visit(GLOSSARY), EDIT);
    const [, savedRows] = await audited(db, () => browser.submit(theForm(edit, EDIT), { definition: second }));
    expect(theAudit(savedRows, 'freestyle.glossary_term.updated', 'hush-catch', ADMIN.id).changes)
      .toEqual({ definition: { before: first, after: second } });
    expect(wordsOf((await glossary()).html)).toContain(second);
    expect(wordsOf((await glossary()).html)).not.toContain(first);

    const remove = theForm(await browser.visit(EDIT), `${GLOSSARY}/hush-catch/remove`);
    const [removed, removedRows] = await audited(db, () => browser.submit(remove));
    expect(removed.path).toBe(GLOSSARY);
    expect(successes(removed)).toHaveLength(1);
    const trail = JSON.stringify(theAudit(removedRows, 'freestyle.glossary_term.removed', 'hush-catch', ADMIN.id));
    for (const kept_ of ['Hush Catch', second, 'silent catch', '/freestyle/concepts', label.moreLabel]) {
      expect(trail).toContain(kept_);
    }
    const [, removedTwice] = await audited(db, () => browser.submit(remove));
    expect(removedTwice).toEqual([]);
    expect(await shownAt()).toBe(0);
    expect((await glossary()).html).toContain('id="term-quiet-landing"');
  });
});
