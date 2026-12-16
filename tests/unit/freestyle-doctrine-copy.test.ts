/**
 * Freestyle doctrine copy states the settled notation doctrine on its
 * authoritative teaching surfaces, and does not reintroduce the specific false
 * constructions the audit corrected.
 *
 * This suite inspects the exact token definitions, Freestyle Concepts entries, reusable
 * operator copy, and known teaching surfaces. It rejects the specific false
 * constructions, scoped to the surfaces where each was found; it is deliberately
 * NOT a repository-wide banned-word scan, and it does not pin the doctrine's
 * positive wording, which curators may reword.
 *
 * Doctrine asserted:
 *  - SAME/OP are component-relative (read against the most recent side-bearing
 *    component, not a fixed plant foot); near and far are other names for
 *    SAME and OP, and neither adds difficulty on its own.
 *  - [XBD] is a cross-body configuration/traversal, independent of SAME/OP, and
 *    is not defined by sharing the centreline-crossing idea with paradox.
 *  - [PDX] marks the paradox relationship on a dexterity; it is not a direction,
 *    and CLIP > OP IN [DEX] is an entry example, not the definition.
 *  - Tapping preserves the base identity and re-authors a downstream base
 *    component's side coordinate (Tapdown: OP OUT encoded as SAME OUT).
 *  - The settled X-Dex trigger set is Atomic/Quantum/Sailing (not Frantic).
 *  - Atom Smasher scores an xdex(+1), independent of [PDX] (never "paradox-like").
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { STAGED_SETS } from '../../freestyle/inputs/curator_content/freestyleSets';
import {
  STAGED_REFERENCE_ENTRIES as OPERATOR_REFERENCE_ENTRIES,
  STAGED_CORE_DEFINITIONS as TIER1_OPERATOR_DEFINITIONS,
  stagedCoreDefinition,
} from '../fixtures/stagedOperatorReference';
import { committedNotation } from '../fixtures/committedNotation';

const ROOT = resolve(__dirname, '../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const lineWith = (text: string, needle: string): string => {
  const l = text.split('\n').find((x) => x.includes(needle));
  if (l === undefined) throw new Error(`no line containing ${JSON.stringify(needle)}`);
  return l;
};

describe('SAME/OP are component-relative, not plant-foot relative', () => {
  const opRender = read('src/services/operationalNotationRendering.ts');
  const moves = read('src/views/freestyle/sets-encyclopedia.hbs');

  it('operational SAME/OP token strings are component-relative, not plant-foot', () => {
    const same = lineWith(opRender, 'SAME:');
    const op = lineWith(opRender, 'OP:');
    expect(same).not.toMatch(/plant foot/);
    expect(op).not.toMatch(/plant foot/);
  });

  it('the set-notation side prose is not plant-foot relative', () => {
    expect(lineWith(moves, 'SAME or OP')).not.toMatch(/same side as the plant foot/);
  });
});

describe('near and far are other names for SAME and OP on every surface that defines them', () => {
  const add = read('src/content/freestyleAddAnalysisContent.ts');
  const terms = read('freestyle/inputs/curator_content/freestyleGlossaryTerms.ts');

  it('the ADD-analysis positional-cues line equates near/far with SAME/OP', () => {
    const line = lineWith(add, 'Positional cues, not difficulty contributions');
    expect(line).not.toMatch(/separate near\/far/);
    expect(line).not.toMatch(/relative to the plant foot/);
  });

  it('the Glossary near and far entries map near to SAME and far to OP, never a separate axis', () => {
    const far = lineWith(terms, 'opposite-side (OP) relation');
    const near = lineWith(terms, 'same-side (SAME) relation');
    for (const def of [far, near]) {
      expect(def).not.toMatch(/separate axis/);
    }
  });
});

describe('[XBD] is cross-body and independent of SAME/OP', () => {
  const edu = read('src/services/symbolicModifierEducation.ts');

  it('XBD teaching copy does not share a centreline-crossing definition with paradox', () => {
    expect(edu).not.toMatch(/shares the centreline-crossing idea with paradox/);
  });
});

describe('OP is a component-relative leg relation, named far, and separate from X-Dex', () => {
  const concepts = read('src/views/freestyle/concepts.hbs');
  const start = concepts.indexOf('id="term-op-not-xdex"');
  const dd = start === -1 ? '' : concepts.slice(start, concepts.indexOf('</dd>', start));

  it('never presents near and far as a separate axis from SAME and OP', () => {
    // The entry is found by its id, so a moved entry fails here rather than
    // leaving the negative below to pass over an empty slice.
    expect(start).not.toBe(-1);
    expect(dd).not.toMatch(/separate positional and naming axis|not synonyms for/i);
  });
});

describe('[PDX] is a paradox-relationship marker, not a direction or a fixed formula', () => {
  const opRender = read('src/services/operationalNotationRendering.ts');
  const notation = read('src/services/notationRendering.ts');
  const svc = read('src/services/freestyleService.ts');
  const concepts = read('src/views/freestyle/concepts.hbs');

  it('no PDX token surface calls it a direction', () => {
    for (const f of [opRender, notation, svc, concepts]) {
      expect(f).not.toMatch(/paradox-direction/);
    }
  });
});

describe('Tapping preserves base identity and re-authors the base side coordinate', () => {
  const tappingDef = stagedCoreDefinition('tapping')!.definition;
  const edu = read('src/services/symbolicModifierEducation.ts');

  it('no tapping surface says the base runs or follows unchanged', () => {
    // Scope the check to the tapping definition/cards, which is where the audit found it.
    expect(tappingDef).not.toMatch(/runs unchanged|follows unchanged|base is unchanged/);
  });

  it('the tapping education card does not say the base dexterity follows unchanged', () => {
    expect(edu).not.toMatch(/base dexterity then follows unchanged/);
  });
});

describe('glossary side section, clipper, XBD labels, and side-variant cards', () => {
  const concepts = read('src/views/freestyle/concepts.hbs');
  const opRender = read('src/services/operationalNotationRendering.ts');
  const related = read('src/services/freestyleRelatedTricks.ts');
  const variantCard = read('src/views/partials/trick-relative-side.hbs');

  it('the Freestyle Concepts side definitions are component-relative and not implied by the entry surface', () => {
    expect(concepts).not.toMatch(/implied for clipper-led tricks/);
    expect(concepts).not.toMatch(/implied for toe-led tricks/);
  });

  it('the Freestyle Concepts Paradox entry is not a third side relationship', () => {
    expect(concepts).not.toMatch(/third side relationship/);
    expect(concepts).not.toMatch(/the body switches sides between dex events/);
  });

  it('the Freestyle Concepts Clipper entry quotes the committed Clipper Stall notation and claims no implicit SS relation', () => {
    const quoted = /canonical Clipper Stall reads <code>([^<]*)<\/code>/.exec(concepts);
    expect(quoted, 'Clipper Stall notation quoted in Concepts').not.toBeNull();
    expect(quoted![1]!.replace(/&gt;/g, '>')).toBe(committedNotation('clipper_stall'));
    expect(concepts).not.toMatch(/Clipper stalls implicitly involve a same-side/);
  });

  it('the XBD token label carries no opposite-side-surface definition', () => {
    expect(lineWith(opRender, 'XBD:')).not.toMatch(/opposite-side surface/);
  });

  it('the side-variant card labels do not gloss near and far as other words', () => {
    expect(related).not.toMatch(/Same-side \(near\)/);
    expect(related).not.toMatch(/Far \(opposite\)/);
  });

  it('the side-variant card intro does not gloss near and far as other words', () => {
    expect(variantCard).not.toMatch(/Same-side \(near\) and far \(opposite\)/);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Settled set classification, held consistent across the projections that
// carry it.
//
// A ruled classification lives in one authoritative place and is restated by
// hand in several others: a token label, a compositional card, an audit row, a
// teaching card, a Concepts example. Each restatement is a place the ruling can
// fail to arrive, and every case below is one that actually did.
//
// Expected values are derived from the authorities rather than repeated here,
// so a future ruling that moves a set moves these assertions with it. The two
// literal lists that remain are documented where they sit, and each is written
// to fail when the thing it records is fixed, so neither outlives its cause.
// ─────────────────────────────────────────────────────────────────────────

/** Sets recorded only from the historical community compilation, with no
 *  platform ruling of their own. No page reads this list, so it lives here with
 *  the checks that use it to tell a set the platform has ruled on from one it
 *  merely records. */
const COMPILATION_ONLY_SET_SLUGS: ReadonlySet<string> = new Set([
  'bubba', 'slapping', 'tapping', 'terraging', 'sailing', 'frantic', 'fairy_atomic',
  'shooting', 'sonic', 'peeking', 'leaning', 'go_go', 'twinspinning', 'neutron',
  'fairy_spinning', 'pixie_inspinning', 'scattered', 'shattered', 'broken', 'finchy',
  'pixie_pinching', 'twisted', 'snapping', 'arctic', 'rooting', 'zoid', 'railing',
]);

/** Sets the platform has ruled on, as opposed to names it merely records from
 *  an outside compilation. A source-only entry carries no platform claim, so
 *  none of the checks below applies to one. */
const PLATFORM_RULED_SETS = new Set(
  STAGED_SETS.filter((s) => !COMPILATION_ONLY_SET_SLUGS.has(s.slug)).map((s) => s.slug),
);

/** Display name to set slug: drops a parenthetical gloss ("Terraging (Double
 *  Pixie)") and takes the first name of a paired title ("Rooting / Rooted"). */
const setSlugFor = (displayName: string): string =>
  displayName
    .split('/')[0]!
    .replace(/\(.*?\)/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');

/** Word-token tooltip labels, read as text because the map is module-private. */
const tokenLabels = (): Map<string, string> => {
  const src = read('src/services/notationRendering.ts');
  const out = new Map<string, string>();
  for (const m of src.matchAll(/^\s*([A-Z][A-Z0-9_]*):\s*'((?:[^'\\]|\\.)*)',/gm)) {
    out.set(m[1]!.toLowerCase(), m[2]!);
  }
  return out;
};

describe('a set the platform has ruled on is not labelled an ordinary operator', () => {
  // Sets that also act as modifiers are labelled "set modifier", which is the
  // ruled dual role and stays legal. What is not legal is filing a ruled set
  // under the body or rotation operators, which is how blazing came to be called
  // a body modifier after being ruled a set in its own right.
  const ORDINARY_OPERATOR = /\b(body|rotation) modifier\b/;

  it('no ruled set is filed under the body or rotation operators', () => {
    const offenders = [...tokenLabels()]
      .filter(([token]) => PLATFORM_RULED_SETS.has(token))
      .filter(([, label]) => ORDINARY_OPERATOR.test(label))
      .map(([token, label]) => `${token}: ${label}`);
    expect(offenders).toEqual([]);
  });

  it('where a ruled set is called a modifier at all, it is called a set modifier', () => {
    // The dual role is real and its wording is the signal: "set modifier" says
    // the token launches and can also be applied, which is what was ruled. Any
    // other modifier wording on a ruled set is the drift this block catches.
    // Derived from the labels themselves, so the roster of dual-role sets never
    // has to be restated here.
    const wrong = [...tokenLabels()]
      .filter(([token]) => PLATFORM_RULED_SETS.has(token))
      .filter(([, label]) => /modifier/.test(label))
      .filter(([, label]) => !/set modifier/.test(label))
      .map(([token, label]) => `${token}: ${label}`);
    expect(wrong).toEqual([]);
  });

  it('the ducking sets are labelled as sets, with the duck named as what scores', () => {
    // Weaving and zulu are ducking sets: their launch incorporates the duck
    // rather than adding it to an existing trick, and the difficulty is the
    // duck's rather than a second charge of their own. Neither writes a token of
    // its own in any notation, so a label here is teaching copy about the set.
    const labels = tokenLabels();
    const present = ['weaving', 'zulu'].filter((t) => labels.has(t));
    const wrong = present.filter((t) => !/set/.test(labels.get(t) ?? ''));
    expect(wrong).toEqual([]);
  });
});

describe('butterfly\'s pinned notation carries the side it is taught on', () => {
  it('the pinned notation is the opposite-side form', () => {
    expect(committedNotation('butterfly')).toMatch(/OP OUT/);
  });
});

describe('the modifier-versus-trick lesson uses operators, not sets', () => {
  const modifierBlock = (): string => {
    const concepts = read('src/views/freestyle/concepts.hbs');
    return concepts.split('<dt>Modifier</dt>')[1]!.split('</dd>')[0]!;
  };
  const examples = (): string[] => {
    const listed = /its own \(([^)]*)\)/.exec(modifierBlock());
    if (listed === null) throw new Error('no modifier example list in the Concepts entry');
    return listed[1]!.split(',').map((e) => e.trim()).filter(Boolean);
  };
  const operatorSlugs = new Set([
    ...OPERATOR_REFERENCE_ENTRIES.map((e) => e.slug),
    ...TIER1_OPERATOR_DEFINITIONS.map((e) => e.slug),
  ]);

  it('every example is an entry in the operator registry', () => {
    expect(examples().filter((e) => !operatorSlugs.has(setSlugFor(e)))).toEqual([]);
  });

  it('no example is a set the platform has ruled on', () => {
    expect(examples().filter((e) => PLATFORM_RULED_SETS.has(setSlugFor(e)))).toEqual([]);
  });

  it('the one-line tell contrasts a registry operator with its bare trick form', () => {
    const tell = /tell: <strong>([^<]*)<\/strong>/.exec(modifierBlock());
    expect(tell, 'modifier tell').not.toBeNull();
    const subject = setSlugFor(tell![1]!.split(' is a modifier')[0]!);
    expect([subject, operatorSlugs.has(subject), PLATFORM_RULED_SETS.has(subject)])
      .toEqual([subject, true, false]);
  });
});

describe('the ruled side relationship is stated, and the source keeps its own claim', () => {
  // The side question is answered: the side a set originates from is the
  // reference, a following component on that side is same-side, and crossing is
  // opposite. Nothing here forbids a platform surface from naming a side for
  // blazing: a prohibition kept past its ruling is how a corpus ends up unable
  // to say what it knows.
  //
  // What survives is the pair of claims the ruling does not touch. The
  // compilation's own reading stays attributed rather than absorbed, and the two
  // sets stay distinct, because what remains unruled is the kind rather than the
  // side: the compilation reads a whirling variant where the platform reads a set.
  const setEntry = (slug: string) => STAGED_SETS.find((s) => s.slug === slug)!;

  it('the set page states the side relation rather than an open question', () => {
    const blazing = setEntry('blazing');
    expect(blazing.explanation).toMatch(/side the set originates from/);
    expect(blazing.explanation).not.toMatch(/not settled/);
  });

  it('the set-education prose does not collapse the set into whirling', () => {
    // The side half of this check retired with the ruling. Collapsing the two
    // sets is a different claim and is still wrong.
    const edu = read('src/services/symbolicSetEducation.ts');
    const blazingLines = edu.split('\n').filter((l) => /blazing/i.test(l));
    const offenders = blazingLines.filter((l) => /\bnot an independent set\b/.test(l));
    expect(offenders).toEqual([]);
  });

  it('the source keeps its own side claim, quoted rather than adopted', () => {
    // Deleting the compilation's reading would destroy the evidence. It stays,
    // attributed.
    const blazing = setEntry('blazing');
    expect(blazing.formula).toMatch(/op side component/);
  });

  it('the crossing is attributed to the set, not to whatever follows it', () => {
    // The correction this pins. The side ruling was written up as "the component
    // that follows sits opposite", and that description fitted the first seven
    // blazing compounds because every one of their bases happens to open on an
    // opposite-side dex. It is not what they do: each carries its base's chain
    // over unchanged and replaces only the set. Paradox whirl is the first base
    // that opens same-side, and it showed the description was wrong rather than
    // the notation.
    //
    // Stated over every surface that teaches this rather than over the one that
    // was corrected first: the earlier sweep fixed three files and missed a
    // fourth, which then told readers the relation was unsettled for a further
    // two days.
    const surfaces = [
      'src/content/freestyleCanonicalSets.ts',
      'src/services/symbolicSetEducation.ts',
      'src/services/freestyleService.ts',
    ];
    const offenders = surfaces.flatMap((path) =>
      read(path)
        .split('\n')
        .map((line, index) => ({ path, line, number: index + 1 }))
        .filter(({ line }) => /component that follows sits opposite/i.test(line)
          || /side relation is (?:un|not )settled/i.test(line))
        .map(({ path: p, number, line }) => `${p}:${number}: ${line.trim().slice(0, 90)}`),
    );
    expect(offenders).toEqual([]);

    const blazing = setEntry('blazing');
    expect(blazing.explanation).toMatch(/whirl forming the set/);
    expect(blazing.explanation).toMatch(/keeps its own side relations/);
  });

  it('neither set is cross-referenced as a variant or alias of the other', () => {
    // They stay distinct named sets because what would rank one under the other
    // is the kind question, which is unruled. The side is not the reason, and
    // nothing forbids a side in these labels.
    const offenders = STAGED_SETS
      .filter((s) => s.slug === 'blazing' || s.slug === 'whirling')
      .flatMap((s) => s.relatedSets.map((r) => ({ from: s.slug, to: r.slug, label: r.label })))
      .filter((r) => r.to === 'blazing' || r.to === 'whirling')
      .filter((r) => /\bvariant\b|\balias\b/i.test(r.label))
      .map((r) => `${r.from} -> ${r.to}: ${r.label}`);
    expect(offenders).toEqual([]);
  });
});
