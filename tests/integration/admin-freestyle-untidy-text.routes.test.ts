/**
 * Every freestyle edit form treats text as the curator left it. Submitted text is
 * tidied before it is stored, and a value stored before that tidying existed may
 * still hold stray spaces or line breaks. A form sent back as shown changes nothing;
 * a save of one field leaves every other stored value exactly as it was; and tidying
 * a stored value is an edit, saved and audited. A required text needs at least one
 * character a reader can see.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertFreestyleTrick,
  insertFreestyleTrickAlias,
  insertFreestyleTrickModifier,
  insertFreestyleTrickSource,
  insertFreestyleFamily,
  insertFreestyleSet,
  insertFreestyleGlossaryTerm,
  insertFreestyleOperator,
  insertFreestyleEvAdjudication,
  createTestSessionJwt,
} from '../fixtures/factories';
import { Browser, theForm } from '../fixtures/formBrowser';

const { dbPath } = setTestEnv('4897');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;

const ADMIN_ID = 'aaaaaaaa-0000-0000-0000-00000000ut01';
const REASON = ' Kept   beside the name while the ruling is open. ';

interface TextField {
  field: string; column: string; stored: string;
  /** What a person types to tidy it, and what is then stored when that differs. */
  typed: string; storedAfter?: string;
  /** What a browser sends for it untouched, when that is not the stored text. */
  sent?: string;
}
interface Editor {
  name: string; page: string; action?: string; table: string; key: string; id: string; fields: TextField[];
}

const messy = (field: string, column: string): TextField =>
  ({ field, column, stored: `Old   ${field}.\n\n\n\nNext line. `, typed: `Old ${field}.\n\nNext line.` });
const spaced = (field: string, column: string): TextField =>
  ({ field, column, stored: `old   ${field} `, typed: `old ${field}` });
const twoLines = (field: string, column: string): TextField =>
  ({ field, column, stored: `old   ${field}\nend`, sent: `old   ${field}end`, typed: `old ${field} end` });

const EDITORS: Editor[] = [
  {
    name: 'trick', page: '/admin/freestyle/tricks/ut_trick/edit', table: 'freestyle_tricks', key: 'slug', id: 'ut_trick',
    fields: [
      { field: 'canonicalName', column: 'canonical_name', stored: 'ut   trick', typed: 'ut trick' },
      { field: 'movementNotation', column: 'notation', stored: 'CLIP  >  <DEX>\n\n\n > toe ', typed: 'CLIP > <DEX>\n> toe' },
      { field: 'executionNotation', column: 'operational_notation', stored: 'CLIP  >  OP  <IN>', typed: 'CLIP > OP <IN>' },
      messy('description', 'description'), messy('shortDescription', 'short_description'),
      messy('executionSummary', 'execution_summary'), messy('learningNotes', 'learning_notes'),
      messy('prerequisiteNotes', 'prerequisite_notes'), twoLines('pronunciation', 'pronunciation'),
      messy('operationalNotationSource', 'operational_notation_source'),
      messy('aboutDerivatives', 'about_derivatives'), messy('aboutNamingNote', 'about_naming_note'),
      twoLines('addDerivation', 'add_derivation'), twoLines('formulaOperator', 'formula_operator'),
      twoLines('expandedNotation', 'expanded_notation'),
      twoLines('movementNotationSubtitle', 'movement_notation_subtitle'),
      twoLines('executionNotationSubtitle', 'execution_notation_subtitle'),
    ],
  },
  {
    name: 'alias', page: '/admin/freestyle/tricks/ut_trick/edit', action: '/admin/freestyle/tricks/ut_trick/aliases/ut_alias',
    table: 'freestyle_trick_aliases', key: 'alias_slug', id: 'ut_alias',
    fields: [
      { field: 'divergenceReason', column: 'display_reason', stored: REASON, typed: 'Kept beside the name while the ruling is open.' },
      messy('provenanceNote', 'provenance_note'),
    ],
  },
  {
    name: 'notation draft', page: '/admin/freestyle/notation-backlog/ut-draft/author',
    table: 'freestyle_ev_adjudications', key: 'candidate_id', id: 'ut-draft',
    fields: [
      { field: 'notation', column: 'authored_notation', stored: 'CLIP  >  <DEX>\n\n\n\n> toe ', typed: 'CLIP > <DEX>\n\n> toe' },
      messy('provenanceNote', 'notation_provenance_note'),
    ],
  },
  {
    name: 'modifier', page: '/admin/freestyle/modifiers/ut_mod/edit', table: 'freestyle_trick_modifiers', key: 'slug', id: 'ut_mod',
    fields: [spaced('modifierName', 'modifier_name'), messy('notes', 'notes'), twoLines('beginnerNote', 'beginner_note')],
  },
  {
    name: 'family', page: '/admin/freestyle/families/ut_family/edit', table: 'freestyle_families', key: 'slug', id: 'ut_family',
    fields: [
      spaced('displayName', 'display_name'), twoLines('hook', 'hook'), messy('description', 'description'),
      twoLines('plainLanguageReading', 'plain_language_reading'), messy('importance', 'importance'),
      { field: 'howToRecognize', column: 'how_to_recognize_json', stored: '["Old   clue","Second  clue"]',
        typed: 'Old clue\nSecond clue', storedAfter: '["Old clue","Second clue"]' },
      twoLines('sharedStructure', 'shared_structure'), messy('trickPageNote', 'trick_page_note'),
    ],
  },
  {
    name: 'set', page: '/admin/freestyle/sets/ut_set/edit', table: 'freestyle_sets', key: 'slug', id: 'ut_set',
    fields: [
      spaced('displayName', 'display_name'), twoLines('formula', 'formula'), messy('explanation', 'explanation'),
      { field: 'relatedSets', column: 'related_sets_json', stored: '[{"slug":"ut_other","label":"Old   label"}]',
        typed: 'ut_other | Old label', storedAfter: '[{"slug":"ut_other","label":"Old label"}]' },
    ],
  },
  {
    name: 'glossary term', page: '/admin/freestyle/glossary/ut-term/edit', table: 'freestyle_glossary_terms', key: 'slug', id: 'ut-term',
    fields: [
      spaced('term', 'term'),
      { field: 'definition', column: 'definition', stored: 'Old   definition.\nNext  line.', typed: 'Old definition. Next line.' },
      { field: 'aliases', column: 'aliases_json', stored: '["Old   other name"]',
        typed: 'Old other name', storedAfter: '["Old other name"]' },
      twoLines('moreLabel', 'more_label'),
    ],
  },
  {
    name: 'operator', page: '/admin/freestyle/operators/ut_op/edit', table: 'freestyle_operators', key: 'slug', id: 'ut_op',
    fields: [
      spaced('name', 'name'), messy('definition', 'definition'), twoLines('decomposition', 'decomposition'),
      messy('decompositionNote', 'decomposition_note'),
      { field: 'workedExamples', column: 'worked_examples_json', stored: '["Old   example"]',
        typed: 'Old example', storedAfter: '["Old example"]' },
      messy('sourceNote', 'source_note'),
    ],
  },
];

const STAMPS = ['updated_at', 'updated_by', 'version', 'notation_authored_at', 'notation_authored_by'];

function rowOf(e: Editor): Record<string, unknown> {
  const row = { ...(db.prepare(`SELECT * FROM ${e.table} WHERE ${e.key} = ?`).get(e.id) as Record<string, unknown>) };
  for (const stamp of STAMPS) delete row[stamp];
  return row;
}
const auditCount = (id: string) =>
  (db.prepare('SELECT COUNT(*) AS n FROM audit_entries WHERE entity_id = ?').get(id) as { n: number }).n;
const total = () => (db.prepare('SELECT COUNT(*) AS n FROM audit_entries').get() as { n: number }).n;

const storedFor = (id: string): Record<string, string> =>
  Object.fromEntries(EDITORS.find((e) => e.id === id)!.fields.map((f) => [f.column, f.stored]));

/** The line breaks a browser drops from the one-line boxes that were left alone. */
const untouched = (e: Editor, except: readonly string[] = []): Record<string, string> =>
  Object.fromEntries(e.fields.filter((f) => f.sent !== undefined && !except.includes(f.field)).map((f) => [f.field, f.sent!]));

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN_ID, slug: 'ut_admin', display_name: 'UT Admin', login_email: 'ut-admin@example.com', is_admin: 1 });
  insertFreestyleTrick(db, {
    slug: 'ut_trick', adds: '4', category: 'compound', review_status: 'curated', is_active: 1, ...storedFor('ut_trick'),
  });
  insertFreestyleTrickAlias(db, 'ut_alias', 'ut_trick', 'ut alias', {
    alias_type: 'historical', alias_display: 1, alias_origin_producer: 'curator-application', ...storedFor('ut_alias'),
  });
  insertFreestyleTrickSource(db, { id: 'ut-src', source_label: 'UT Source' });
  const draft = {
    ev_state: 'parser', final_disposition: 'C', object_type: 'complete-trick', blocker_id: 'settled-modifier',
    notation_derivation_method: 'transcription', notation_authored_at: '2026-08-01T00:00:00.000Z', notation_authored_by: ADMIN_ID,
  };
  insertFreestyleEvAdjudication(db, {
    ...draft, candidate_id: 'ut-draft', submitted_name: 'UT Draft', notation_evidence_basis: 'source-notation', ...storedFor('ut-draft'),
  });
  for (const [id, name] of [['ut-publish', 'UT Publish'], ['ut-publish-2', 'UT Publish 2']]) {
    insertFreestyleEvAdjudication(db, {
      ...draft, candidate_id: id, submitted_name: name, notation_evidence_basis: 'source-notation',
      authored_notation: 'CLIP > OP CLIP [XBD] [DEL]', notation_provenance_note: 'From the source.',
    });
  }
  insertFreestyleTrickModifier(db, { slug: 'ut_mod', ...storedFor('ut_mod') });
  const { how_to_recognize_json: clues, ...family } = storedFor('ut_family');
  insertFreestyleFamily(db, { slug: 'ut_family', how_to_recognize: JSON.parse(clues) as string[], ...family });
  insertFreestyleSet(db, { slug: 'ut_other', sort_order: 1 });
  const { related_sets_json: related, ...set } = storedFor('ut_set');
  insertFreestyleSet(db, {
    slug: 'ut_set', sort_order: 2, related_sets: JSON.parse(related) as { slug: string; label: string }[], ...set,
  });
  const { aliases_json: others, ...term } = storedFor('ut-term');
  insertFreestyleGlossaryTerm(db, {
    slug: 'ut-term', aliases: JSON.parse(others) as string[], more_href: '/freestyle/tricks', ...term,
  });
  const { worked_examples_json: examples, ...operator } = storedFor('ut_op');
  insertFreestyleOperator(db, { slug: 'ut_op', worked_examples: JSON.parse(examples) as string[], ...operator });
  createApp = await importApp();
});

afterAll(() => { db.close(); cleanupTestDb(dbPath); });

describe('freestyle editors: stored text the tidying would change', () => {
  // Defect caught: a curator opens a form and presses Save with nothing changed, and
  // the stored text is rewritten and logged as an edit nobody made; or a stored value
  // the curator tidies is reported as unchanged and stays untidy; or saving one field
  // rewrites another without a word in the audit log.
  it.each(EDITORS)('$name: an untouched form writes nothing, and one tidied field changes that field alone', async (e) => {
    const action = e.action ?? e.page;
    const browser = new Browser(await createApp()).signedInAs({ id: ADMIN_ID }, 'admin');
    const seeded = rowOf(e);
    for (const f of e.fields) expect(seeded[f.column], f.field).toBe(f.stored);

    const audits = auditCount(e.id);
    const landed = await browser.submit(theForm(await browser.visit(e.page), action), untouched(e));
    expect(landed.first.status).toBe(303);
    expect(rowOf(e)).toEqual(seeded);
    expect(auditCount(e.id)).toBe(audits);

    const expected = { ...seeded };
    const done: string[] = [];
    for (const [i, f] of e.fields.entries()) {
      done.push(f.field);
      const saved = await browser.submit(theForm(await browser.visit(e.page), action), { ...untouched(e, done), [f.field]: f.typed });
      expect(saved.first.status, f.field).toBe(303);
      expected[f.column] = f.storedAfter ?? f.typed;
      expect(rowOf(e), f.field).toEqual(expected);
      expect(auditCount(e.id), f.field).toBe(audits + i + 1);
    }
  });
});

describe('freestyle editors: a required text no reader can see', () => {
  const UNSEEN = ['\u200b', '\u2060 \u200d', '\u3164', '\u2800', '\u0301'];
  const post = async (path: string, form: Record<string, string>) => request(await createApp()).post(path)
    .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`).type('form').send(form);

  const modifier = { modifierName: 'Seen', addBonus: '1', modifierType: 'body' };
  const set = { displayName: 'Seen', setGroup: 'true-core', explanation: 'Seen.' };
  const family = { displayName: 'Seen', tier: 'family_parent', sortOrder: '0' };
  const term = { term: 'Seen', definition: 'Seen.' };
  const operator = { name: 'Seen', kind: 'body', definition: 'Seen.' };
  const source = { id: 'ut-unseen', sourceType: 'curated', sourceLabel: 'Seen', retrievedAt: '2026-04-20T00:00:00.000Z' };
  const trick = { canonicalName: 'ut trick', adds: '4', category: 'compound', reviewStatus: 'curated', isActive: 'on', sortOrder: '0' };
  const author = { notation: 'CLIP > toe', evidenceBasis: 'source-notation', derivationMethod: 'transcription' };
  const publish = {
    canonicalName: 'ut publish', adds: '2', baseTrick: 'ut_trick', category: 'compound',
    sourceId: 'ut-src', sourceAssertedNotation: 'CLIP > toe',
  };

  // Defect caught: a name, definition or notation made only of characters nobody can
  // see passes the required check, so the public page shows a blank where it belongs.
  it.each<[string, string, Record<string, string>, string]>([
    ['trick name', '/admin/freestyle/tricks/ut_trick/edit', trick, 'canonicalName'],
    ['new alias text', '/admin/freestyle/tricks/ut_trick/aliases', { aliasText: 'Seen', aliasType: 'common' }, 'aliasText'],
    ['alias reason', '/admin/freestyle/tricks/ut_trick/aliases/ut_unseen', { aliasType: 'historical', aliasDisplay: 'on' }, 'divergenceReason'],
    ['draft notation', '/admin/freestyle/notation-backlog/ut-draft/author', author, 'notation'],
    ['published name', '/admin/freestyle/notation-backlog/ut-publish/publish', publish, 'canonicalName'],
    ['published source notation', '/admin/freestyle/notation-backlog/ut-publish-2/publish', { ...publish, canonicalName: 'ut publish 2' }, 'sourceAssertedNotation'],
    ['source label', '/admin/freestyle/sources', source, 'sourceLabel'],
    ['new modifier name', '/admin/freestyle/modifiers', { slug: 'ut_new_mod', ...modifier }, 'modifierName'],
    ['modifier name', '/admin/freestyle/modifiers/ut_mod/edit', modifier, 'modifierName'],
    ['family name', '/admin/freestyle/families/ut_family/edit', family, 'displayName'],
    ['new set name', '/admin/freestyle/sets', { slug: 'ut_new_set', ...set }, 'displayName'],
    ['set name', '/admin/freestyle/sets/ut_set/edit', set, 'displayName'],
    ['set explanation', '/admin/freestyle/sets/ut_set/edit', set, 'explanation'],
    ['new term', '/admin/freestyle/glossary', { slug: 'ut-new-term', ...term, term: 'Seen first' }, 'term'],
    ['term', '/admin/freestyle/glossary/ut-term/edit', term, 'term'],
    ['term definition', '/admin/freestyle/glossary/ut-term/edit', term, 'definition'],
    ['term link label', '/admin/freestyle/glossary/ut-term/edit', { ...term, moreHref: '/freestyle/tricks' }, 'moreLabel'],
    ['new operator name', '/admin/freestyle/operators', { slug: 'ut_new_op', ...operator }, 'name'],
    ['operator name', '/admin/freestyle/operators/ut_op/edit', operator, 'name'],
    ['operator definition', '/admin/freestyle/operators/ut_op/edit', operator, 'definition'],
  ])('%s is refused and nothing is written', async (_name, path, form, field) => {
    if (field === 'divergenceReason' && !db.prepare("SELECT 1 FROM freestyle_trick_aliases WHERE alias_slug = 'ut_unseen'").get()) {
      insertFreestyleTrickAlias(db, 'ut_unseen', 'ut_trick', 'ut unseen', { alias_type: 'common' });
    }
    const before = total();
    for (const unseen of UNSEEN) {
      // Repeated past the length a reason needs, so only what it shows can refuse it.
      const res = await post(path, { ...form, [field]: unseen.repeat(20) });
      expect(res.status, JSON.stringify(unseen)).toBe(422);
      expect(total(), JSON.stringify(unseen)).toBe(before);
    }
    // The same form with words in that field is accepted, so nothing else refused it.
    const seen = await post(path, { ...form, [field]: form[field] ?? 'Words a reader can see.' });
    expect(seen.status).toBe(303);
  });
});
