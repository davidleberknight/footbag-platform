/**
 * An administrator's whole journeys from an observed name to a dictionary trick,
 * from the dashboard to what a signed-out visitor then reads. One name goes from
 * the workbench through the notation backlog, its draft and the publication
 * form; the other is a trick held out of the dictionary, published from the
 * trick editor. Each one goes through the links and forms the pages serve, makes
 * the mistake a curator realistically makes, sends the good form twice, and
 * reads the audit trail.
 *
 * The two names are real ones, carrying the shape their stored rulings hold,
 * because the workbench and the public page both read their names from the
 * committed corpus.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertFreestyleEvAdjudication,
  insertFreestyleTrick,
  insertFreestyleTrickModifier,
  insertFreestyleTrickSource,
  insertMember,
} from '../fixtures/factories';
import { seedStagedFamilies } from '../fixtures/stagedFamilies';
import { Browser, formsOn, theForm, type Page } from '../fixtures/formBrowser';
import {
  DASHBOARD, audited, follow, linksOf, rowsWith, shown, successes, theAudit, untick, wordsOf,
} from './admin-freestyle.journey-kit';

const { dbPath } = setTestEnv('4864');

let app: ReturnType<Awaited<ReturnType<typeof importApp>>>;
let db: BetterSqlite3.Database;

const ADMIN = { id: 'aaaaaaaa-0000-0000-0000-000000004864' };
const MEMBER = { id: 'bbbbbbbb-0000-0000-0000-000000004864' };

const WORKBENCH = '/admin/freestyle/emerging-vocabulary';
const BACKLOG = '/admin/freestyle/notation-backlog';
const DRAFTS = '/admin/freestyle/notation-drafts';

const RELEASED = 'ev-released';
const RELEASED_NAME = 'Paradox Delusion';
const HELD = 'ev-held';
const HELD_NAME = 'Spyro Mirage';
const FOUR_ADD = 'CLIP > OP IN [DEX] > OP OUT [DEX] > SAME CLIP [XBD] [DEL]';

const curator = () => new Browser(app).signedInAs(ADMIN, 'admin');
const visit = (path: string): Promise<Page> => new Browser(app).visit(path);

const ruling = (id: string) =>
  db.prepare('SELECT * FROM freestyle_ev_adjudications WHERE candidate_id = ?').get(id) as Record<string, unknown>;

/** The names the workbench packet still holds open. */
const openNames = (html: string): string[] =>
  [...html.matchAll(/<ul class="observational-tracked-list">([\s\S]*?)<\/ul>/g)]
    .flatMap((m) => [...m[1].matchAll(/<li>([\s\S]*?)<\/li>/g)].map((li) => wordsOf(li[1]).replace(/ database-tracked$/, '')));

/** Whether a visitor is told this name still waits on an open question or decision. */
async function openPublicly(name: string): Promise<boolean> {
  const page = await visit('/freestyle/emerging-vocabulary');
  expect(page.status).toBe(200);
  const open = page.html.match(/<section[^>]*id="open-investigations"[\s\S]*?<\/section>/);
  expect(open, 'the open investigations').not.toBeNull();
  // A name fills its own element, so a longer name holding it is not it.
  return [...open![0].matchAll(/>([^<]+)</g)].some((m) => wordsOf(m[1]) === name);
}

beforeAll(async () => {
  db = createTestDb(dbPath);
  seedStagedFamilies(db);
  insertMember(db, { id: ADMIN.id, slug: 'funnel_admin', display_name: 'Funnel Admin', login_email: 'funnel-admin@example.com', is_admin: 1 });
  insertMember(db, { id: MEMBER.id, slug: 'funnel_member', display_name: 'Funnel Member', login_email: 'funnel-member@example.com' });
  insertFreestyleTrick(db, { slug: 'whirl', canonical_name: 'whirl', adds: '3', base_trick: 'whirl', trick_family: 'whirl', category: 'dex', sort_order: 10 });
  insertFreestyleTrick(db, { slug: 'mirage', canonical_name: 'mirage', adds: '2', base_trick: 'mirage', trick_family: 'mirage', category: 'dex', sort_order: 20 });
  insertFreestyleTrickSource(db, { id: 'shred-list', source_label: 'Shred List' });
  insertFreestyleTrickModifier(db, { slug: 'paradox', modifier_name: 'paradox', add_bonus: 1, modifier_type: 'body' });
  insertFreestyleEvAdjudication(db, {
    candidate_id: RELEASED, submitted_name: RELEASED_NAME, normalized_name: 'paradoxdelusion',
    ev_state: 'parser', final_disposition: 'C', evidence_state: 'compositional-name-only',
    blocker_id: 'D7', blocker_subtype: 'settled-modifier-on-published-terminal', hold_kind: 'parser',
    source: 'SG', owner: 'james', confidence: 'medium',
  });
  insertFreestyleTrick(db, {
    slug: 'spyro_mirage', canonical_name: HELD_NAME, adds: '4', base_trick: 'mirage', trick_family: 'mirage',
    category: 'compound', review_status: 'pending', is_active: 0,
  });
  insertFreestyleEvAdjudication(db, {
    candidate_id: HELD, submitted_name: HELD_NAME, normalized_name: 'spyromirage',
    ev_state: 'doctrine', final_disposition: 'C', blocker_id: 'Q14', published_trick_slug: 'spyro_mirage',
  });
  app = (await importApp())();
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

describe('an observed name, from the workbench to the dictionary', () => {
  // Defect caught: a settled name stalls between two screens, is published with
  // a difficulty its notation contradicts, twice, or without its ruling closing,
  // or a visitor meets the trick while its name still reads as undecided.
  it('is drafted, published once, resolved and shown to visitors', async () => {
    for (const path of [WORKBENCH, BACKLOG, DRAFTS, `${BACKLOG}/${RELEASED}/author`, `${BACKLOG}/${RELEASED}/publish`]) {
      expect((await visit(path)).path, path).toBe('/login');
      expect((await new Browser(app).signedInAs(MEMBER).visit(path)).status, path).toBe(403);
    }
    expect((await curator().visit(`${BACKLOG}/ev-no-such/author`)).status).toBe(404);

    const browser = curator();
    const [backlog, readRows] = await audited(db, async () => {
      const workbench = await follow(browser, await browser.visit(DASHBOARD), WORKBENCH);
      expect(openNames(workbench.html)).toContain(RELEASED_NAME);
      return follow(browser, workbench, BACKLOG);
    });
    expect(readRows).toEqual([]);
    expect(rowsWith(backlog.html, RELEASED_NAME)).toHaveLength(1);
    // The held name waits on a doctrine question, so it is not here to author.
    expect(rowsWith(backlog.html, HELD_NAME)).toEqual([]);
    expect(await openPublicly(RELEASED_NAME)).toBe(true);

    // The slip: saying it was derived, and not under which convention.
    const AUTHOR = `${BACKLOG}/${RELEASED}/author`;
    const author = theForm(await follow(browser, backlog, AUTHOR), AUTHOR);
    const settled = ruling(RELEASED);
    const [refused, refusedRows] = await audited(db, () => browser.submit(author, {
      notation: FOUR_ADD, evidenceBasis: 'source-notation', derivationMethod: 'convention-derivation',
    }));
    expect(refused.status).toBe(422);
    expect(refusedRows).toEqual([]);
    expect(ruling(RELEASED)).toEqual(settled);
    const kept = theForm(refused, AUTHOR);
    expect(shown(kept, 'notation')).toBe(FOUR_ADD);
    expect(shown(kept, 'evidenceBasis')).toBe('source-notation');

    const right = { derivationMethod: 'transcription', provenanceNote: 'Copied from the list as written.' };
    const [drafted, draftRows] = await audited(db, () => browser.submit(kept, right));
    expect(successes(drafted)).toHaveLength(1);
    expect(theAudit(draftRows, 'freestyle.adjudication_notation.authored', RELEASED, ADMIN.id)).toMatchObject({
      notation: FOUR_ADD, evidenceBasis: 'source-notation', derivationMethod: 'transcription',
      provenanceNote: right.provenanceNote, previousNotation: null, previousEvidenceBasis: null,
    });
    const [, draftedTwice] = await audited(db, () => browser.submit(kept, right));
    expect(draftedTwice).toEqual([]);
    for (const column of ['ev_state', 'final_disposition', 'blocker_id', 'owner', 'published_trick_slug']) {
      expect(ruling(RELEASED)[column], column).toEqual(settled[column]);
    }
    expect((await visit('/freestyle/tricks/paradox_delusion')).status).toBe(404);
    const after = await browser.visit(BACKLOG);
    expect(rowsWith(after.html, RELEASED_NAME)).toEqual([]);
    const drafts = await follow(browser, after, DRAFTS);
    expect(rowsWith(drafts.html, RELEASED_NAME, FOUR_ADD)).toHaveLength(1);

    // Publication. The slip: an ADD the notation's four brackets contradict.
    const PUBLISH = `${BACKLOG}/${RELEASED}/publish`;
    const publication = await follow(browser, drafts, PUBLISH);
    expect(wordsOf(publication.html)).toContain(FOUR_ADD);
    const choices = {
      canonicalName: 'paradox delusion', adds: '5', baseTrick: 'whirl', category: 'compound',
      description: 'Two circles with the hips turned away.', aliases: 'Delusional', sourceId: 'shred-list',
      sourceUrl: 'https://example.org/shred-list', sourceAssertedNotation: 'clip > in > out > clip', modifierLinks: 'paradox',
    };
    const [wrong, wrongRows] = await audited(db, () => browser.submit(theForm(publication, PUBLISH), choices));
    expect(wrong.status).toBe(422);
    expect(wrongRows).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM freestyle_tricks WHERE slug = 'paradox_delusion'").get()).toEqual({ n: 0 });
    const correct = theForm(wrong, PUBLISH);
    for (const [name, value] of Object.entries(choices)) expect(shown(correct, name), name).toBe(value);

    const [published, publishedRows] = await audited(db, () => browser.submit(correct, { adds: '4' }));
    expect(published.path).toBe('/admin/freestyle/tricks/paradox_delusion/edit');
    expect(successes(published)).toHaveLength(1);
    expect(theAudit(publishedRows, 'freestyle.trick.published', 'paradox_delusion', ADMIN.id)).toMatchObject({
      candidateId: RELEASED, canonicalName: 'paradox delusion', adds: '4', baseTrick: 'whirl', family: 'whirl',
      category: 'compound', aliasSlugs: ['delusional'], sourceId: 'shred-list', modifierSlugs: ['paradox'],
    });
    const trick = db.prepare("SELECT * FROM freestyle_tricks WHERE slug = 'paradox_delusion'").get() as Record<string, unknown>;
    expect(trick).toMatchObject({
      adds: '4', is_active: 1, review_status: 'curated', trick_family: 'whirl', operational_notation: FOUR_ADD,
      notation_evidence_basis: 'source-notation', notation_derivation_method: 'transcription',
    });
    expect(trick.sort_order as number).toBeGreaterThan(20);
    expect(ruling(RELEASED).published_trick_slug).toBe('paradox_delusion');

    // A second press makes no second trick, and the ruling is now history.
    const [, publishedTwice] = await audited(db, () => browser.submit(correct, { adds: '4' }));
    expect(publishedTwice).toEqual([]);
    for (const path of [AUTHOR, PUBLISH]) {
      const history = await browser.visit(path);
      expect(history.status, path).toBe(200);
      expect(formsOn(history.html).filter((f) => f.action === path), path).toEqual([]);
    }
    expect(rowsWith((await browser.visit(DRAFTS)).html, RELEASED_NAME)).toEqual([]);
    expect(openNames((await browser.visit(WORKBENCH)).html)).not.toContain(RELEASED_NAME);

    const page = await visit('/freestyle/tricks/paradox_delusion');
    expect(page.status).toBe(200);
    expect(wordsOf(page.html)).toContain('4 ADD');
    expect(wordsOf(page.html)).toContain(choices.description);
    expect(wordsOf(page.html)).toContain('Delusional');
    expect(linksOf((await visit('/freestyle/search?q=delusional')).html)).toContain('/freestyle/tricks/paradox_delusion');
    expect(await openPublicly(RELEASED_NAME)).toBe(false);
  });
});

describe('a held trick, published from the trick editor', () => {
  // Defect caught: a trick whose structure was contested leaks to visitors while
  // held, or is published with its ruling left open on the workbench.
  it('is hidden from visitors, found by the curator, and settles its ruling once published', async () => {
    const PAGE = '/freestyle/tricks/spyro_mirage';
    const EDIT = '/admin/freestyle/tricks/spyro_mirage/edit';
    expect((await visit(PAGE)).status).toBe(404);
    expect(linksOf((await visit('/freestyle/search?q=spyro+mirage')).html)).not.toContain(PAGE);
    expect(await openPublicly(HELD_NAME)).toBe(true);

    const browser = curator();
    const workbench = await follow(browser, await browser.visit(DASHBOARD), WORKBENCH);
    // It waits on a rules question, and the workbench table finds it by that question.
    const filters = formsOn(workbench.html).find((f) => f.action === WORKBENCH)!;
    expect(filters.fields.find((f) => f.name === 'dimension')!.offered).toContain('blockerId');
    const waiting = await browser.visit(`${WORKBENCH}?dimension=blockerId&value=Q14`);
    // Not the longer names that end in it.
    const named = rowsWith(waiting.html, HELD_NAME, 'Q14').filter((row) => wordsOf(row).startsWith(HELD_NAME));
    expect(named).toHaveLength(1);
    expect(rowsWith(waiting.html, RELEASED_NAME)).toEqual([]);
    await follow(browser, await browser.visit(DASHBOARD), '/admin/freestyle/tricks');
    const pending = await browser.visit('/admin/freestyle/tricks?reviewStatus=pending');
    expect(rowsWith(pending.html, 'whirl')).toEqual([]);
    const edit = await follow(browser, pending, EDIT);

    // The slip: publishing with a base trick nobody has recorded.
    const publishing = { isActive: 'on', reviewStatus: 'expert_reviewed' };
    const open = ruling(HELD);
    const [refused, refusedRows] = await audited(db, () =>
      browser.submit(theForm(edit, EDIT), { ...publishing, baseTrick: 'mirrage' }));
    expect(refused.status).toBe(422);
    expect(refusedRows).toEqual([]);
    expect(ruling(HELD)).toEqual(open);
    expect((await visit(PAGE)).status).toBe(404);
    const kept = theForm(refused, EDIT);
    expect(shown(kept, 'reviewStatus')).toBe('expert_reviewed');
    // The box the curator ticked is still ticked.
    untick(kept, 'isActive');

    const [saved, savedRows] = await audited(db, () => browser.submit(kept, { baseTrick: 'mirage' }));
    expect(successes(saved)).toHaveLength(1);
    expect(theAudit(savedRows, 'freestyle.trick.updated', 'spyro_mirage', ADMIN.id).changes).toEqual({
      is_active: { before: 0, after: 1 },
      review_status: { before: 'pending', after: 'expert_reviewed' },
      // The ruling it settles keeps what it said before.
      ev_state: { before: 'doctrine', after: 'canonical' },
      hold_kind: { before: '', after: 'canonical' },
      match_type: { before: '', after: 'promoted-canonical' },
      final_disposition: { before: 'C', after: 'A' },
      matched_existing_object: { before: '', after: 'spyro_mirage' },
    });
    const [, twice] = await audited(db, () => browser.submit(kept, { baseTrick: 'mirage' }));
    expect(twice).toEqual([]);

    expect(ruling(HELD)).toMatchObject({ published_trick_slug: 'spyro_mirage' });
    expect(ruling(HELD).final_disposition).not.toBe('C');
    expect(await openPublicly(HELD_NAME)).toBe(false);
    expect((await visit(PAGE)).status).toBe(200);
    expect(linksOf((await visit('/freestyle/search?q=spyro+mirage')).html)).toContain(PAGE);
  });
});
