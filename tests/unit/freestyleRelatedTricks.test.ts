/**
 * Unit tests for buildRelatedTricks.
 *
 * Verifies the deterministic Related-Tricks selection contract:
 *   - R1 (same family) > R2 (modifier-prefix) > R3 (grandparent)
 *   - R3 gates on R1+R2 < 6 AND no duplicate
 *   - within each rule group, ADD-bucket round-robin sampling (low/mid/high mixed)
 *   - max 8 results total
 *   - public-surface invariant: modifier-category rows excluded
 */
import { describe, it, expect } from 'vitest';
import { FreestyleTrickRow } from '../../src/db/db';
import {
  buildRelatedTricks, buildRelativeSideVariants, baseAtomCrossLinkFor, ATOM_OPERATOR_CROSSLINKS,
} from '../../src/services/freestyleRelatedTricks';

describe('operator -> base atom cross-links', () => {
  it('maps each operator back to the atom that links to it', () => {
    const pairs = Object.entries(ATOM_OPERATOR_CROSSLINKS);
    expect(pairs.length).toBeGreaterThan(0);
    for (const [atom, operator] of pairs) {
      expect(baseAtomCrossLinkFor(operator), operator).toBe(atom);
    }
  });
  it('returns null for concepts with no counterpart', () => {
    expect(baseAtomCrossLinkFor('spin')).toBeNull();
    expect(baseAtomCrossLinkFor('ducking')).toBeNull();
  });
});

function row(
  slug: string,
  adds: string,
  category: string,
  base_trick: string,
  trick_family: string,
): FreestyleTrickRow {
  return {
    slug,
    canonical_name: slug.replace(/_/g, ' '),
    adds,
    base_trick,
    trick_family,
    category,
    description:    null,
    aliases_json:   null,
    notation:       null,
    operational_notation: null,
    sort_order:     0,
    family_override: null,
    trick_kind:     null,
    terminal_cohort: null,
    terminal_cohort_position: null,
    reverse_pair_base: null,
  };
}

// Fixture mirrors the live dictionary subset relevant to the worked
// examples (mirage / osis / whirl / atomic-torque), plus a modifier
// row to verify exclusion.
const FIXTURE: FreestyleTrickRow[] = [
  // mirage family
  row('mirage',          '2', 'dex',      'mirage', 'mirage'),
  row('paradox_mirage',  '3', 'compound', 'mirage', 'mirage'),
  row('smear',           '3', 'compound', 'mirage', 'mirage'),
  row('atom_smasher',    '4', 'compound', 'mirage', 'mirage'),
  row('blur',            '4', 'compound', 'mirage', 'mirage'),
  row('fury',            '4', 'compound', 'mirage', 'mirage'),

  // osis family
  row('osis',            '3', 'compound', 'osis',   'osis'),
  row('blender',         '4', 'compound', 'osis',   'osis'),
  row('ducking_osis',    '4', 'compound', 'osis',   'osis'),
  row('spinning_osis',   '4', 'compound', 'osis',   'osis'),
  row('stepping_osis',   '4', 'compound', 'osis',   'osis'),
  row('torque',          '4', 'compound', 'osis',   'osis'),
  row('furious_osis',  '5', 'compound', 'osis',   'osis'),

  // torque family (grandchildren of osis via torque)
  row('paradox_torque',  '5', 'compound', 'torque', 'torque'),
  row('mobius',          '5', 'compound', 'torque', 'torque'),
  row('atomic_torque',   '6', 'compound', 'torque', 'torque'),
  row('blurry_torque',   '6', 'compound', 'torque', 'torque'),
  row('spinning_torque', '6', 'compound', 'torque', 'torque'),

  // whirl family — full set, will exercise the cap
  row('whirl',                    '3', 'dex',      'whirl', 'whirl'),
  row('rev_up',                   '3', 'dex',      'whirl', 'whirl'),
  row('rev_whirl',                '3', 'dex',      'whirl', 'whirl'),
  row('ducking_whirl',            '4', 'compound', 'whirl', 'whirl'),
  row('paradox_whirl',            '4', 'compound', 'whirl', 'whirl'),
  row('stepping_whirl',           '4', 'compound', 'whirl', 'whirl'),
  row('symposium_whirl',          '4', 'compound', 'whirl', 'whirl'),
  row('tapping_whirl',            '4', 'compound', 'whirl', 'whirl'),
  row('blurry_whirl',             '5', 'compound', 'whirl', 'whirl'),
  row('paradox_symposium_whirl',  '5', 'compound', 'whirl', 'whirl'),
  row('spinning_whirl',           '5', 'compound', 'whirl', 'whirl'),
  row('tomahawk',                 '5', 'compound', 'whirl', 'whirl'),
  row('spinning_symposium_whirl', '6', 'compound', 'whirl', 'whirl'),

  // butterfly family — only the atomic-prefix sibling needed for atomic-torque R2
  row('atomic_butterfly', '4', 'compound', 'butterfly', 'butterfly'),

  // cross-family modifier-prefix peers for paradox-mirage's R2
  row('paradox_blender', '5', 'compound', 'blender', 'blender'),
  row('paradox_drifter', '4', 'compound', 'drifter', 'drifter'),

  // ── illusion family + sparse-family compounds (avalanche / spike-hammer)
  // for R4 (parent base trick) testing. avalanche's trick_family is its
  // own base_trick (paradox-illusion), which means R1 finds zero
  // siblings; R3 finds the grandparent (illusion); R4 (new) finds the
  // direct parent (paradox-illusion).
  row('illusion',         '2', 'dex',      'illusion',         'illusion'),
  row('paradox_illusion', '3', 'compound', 'illusion',         'illusion'),
  row('avalanche',        '5', 'compound', 'paradox_illusion', 'paradox_illusion'),

  // ── airborne contact-surface primitives (self-families) + a `double-*`
  // multiplier compound. Exercises the R2 modifier-prefix allowlist (double is
  // a multiplier, not a modifier) and the explicit neighborhood overlay.
  row('double_knee',     '1', 'body',     'double_knee',    'double_knee'),
  row('flying_inside',   '1', 'body',     'flying_inside',  'flying_inside'),
  row('flying_outside',  '1', 'body',     'flying_outside', 'flying_outside'),
  row('flying_clipper',  '2', 'body',     'clipper',        'clipper'),
  row('double_leg_over', '3', 'compound', 'legover',        'legover'),

  // ── surface stalls (self-families) for the mutual stall-neighborhood overlay.
  row('toe_stall',     '1', 'surface', 'toe_stall',     'toe_stall'),
  row('inside_stall',  '1', 'surface', 'inside_stall',  'inside_stall'),
  row('clipper_stall', '2', 'surface', 'clipper_stall', 'clipper_stall'),
  row('head_stall',    '1', 'surface', 'head_stall',    'head_stall'),
  row('neck_stall',    '1', 'surface', 'neck_stall',    'neck_stall'),

  // modifier-category row that MUST be excluded from any related list
  row('paradox', 'modifier', 'modifier', 'paradox', 'paradox'),
];

function pick(slug: string): FreestyleTrickRow {
  const r = FIXTURE.find(x => x.slug === slug);
  if (!r) throw new Error(`fixture missing slug: ${slug}`);
  return r;
}

describe('buildRelatedTricks — modifier-prefix allowlist + neighborhood overlay', () => {
  it('does not prefix-match the non-modifier "double" across families', () => {
    // Under the old first-segment rule, double-leg-over pulled in every other
    // double-* slug (double-knee etc.); "double" is a multiplier, not a modifier.
    const slugs = buildRelatedTricks(pick('double_leg_over'), FIXTURE).map(r => r.slug);
    expect(slugs).not.toContain('double_knee');
  });

  it('double-knee surfaces its airborne contact neighbors, not unrelated double-* tricks', () => {
    const result = buildRelatedTricks(pick('double_knee'), FIXTURE);
    expect(result.map(r => `${r.rule}:${r.slug}`)).toEqual([
      'neighborhood:flying_inside',
      'neighborhood:flying_outside',
      'neighborhood:flying_clipper',
    ]);
  });

  it('foot stalls relate to each other as a neighborhood, not to body stalls', () => {
    const result = buildRelatedTricks(pick('toe_stall'), FIXTURE);
    expect(result.every(r => r.rule === 'neighborhood')).toBe(true);
    const slugs = result.map(r => r.slug);
    expect(slugs).toEqual(expect.arrayContaining(['inside_stall', 'clipper_stall']));
    expect(slugs).not.toContain('head_stall');
  });

  it('body stalls relate to each other, not across to the foot-stall group', () => {
    const slugs = buildRelatedTricks(pick('head_stall'), FIXTURE).map(r => r.slug);
    expect(slugs).toContain('neck_stall');
    expect(slugs).not.toContain('toe_stall');
  });
});

describe('buildRelatedTricks — worked examples', () => {
  it('mirage: 5 results, all R1, no cap', () => {
    const result = buildRelatedTricks(pick('mirage'), FIXTURE);
    expect(result.map(r => r.slug)).toEqual([
      'paradox_mirage', 'atom_smasher', 'smear', 'blur', 'fury',
    ]);
    expect(result.every(r => r.rule === 'family')).toBe(true);
  });

  it('whirl: 8 results capped, all R1, ADD-bucket round-robin', () => {
    const result = buildRelatedTricks(pick('whirl'), FIXTURE);
    expect(result.map(r => r.slug)).toEqual([
      'rev_up',
      'ducking_whirl',
      'blurry_whirl',
      'spinning_symposium_whirl',
      'rev_whirl',
      'paradox_whirl',
      'paradox_symposium_whirl',
      'stepping_whirl',
    ]);
    expect(result.every(r => r.rule === 'family')).toBe(true);
  });

  it('atomic-torque: R1 → R2 → R3 → R4 ordering with R3/R4 both firing', () => {
    // atomic-torque's base_trick=torque sits in the osis trick_family
    // rather than a torque family, so R1 cannot surface it; R4 (parent
    // base trick) is the rule that does.
    const result = buildRelatedTricks(pick('atomic_torque'), FIXTURE);
    expect(result.map(r => `${r.rule}:${r.slug}`)).toEqual([
      'family:mobius',
      'family:blurry_torque',
      'family:paradox_torque',
      'family:spinning_torque',
      'modifier-prefix:atomic_butterfly',
      'grandparent:osis',
      'parent:torque',
    ]);
  });
});

describe('buildRelatedTricks — rule contracts', () => {
  it('excludes modifier-category rows, even one sharing the family', () => {
    // The modifier row sits in the mirage family, so only the category filter
    // keeps it out of the family rule; its non-modifier sibling stays in.
    const rows = [...FIXTURE, row('mirage_modifier', '2', 'modifier', 'mirage', 'mirage')];
    const slugs = buildRelatedTricks(pick('paradox_mirage'), rows).map(r => r.slug);
    expect(slugs).toContain('smear');
    expect(slugs).not.toContain('mirage_modifier');
  });

  // A trick whose base has a base of its own in another family, with a
  // controllable number of family siblings: the grandparent and parent rules
  // may fire only while the family rule yields fewer than six. Six siblings
  // leave room under the cap of eight, so an ungated rule would show.
  const gated = (siblings: number): FreestyleTrickRow[] => [
    row('current_trick', '3', 'compound', 'parent_trick', 'shared_family'),
    ...Array.from({ length: siblings }, (_, i) =>
      row(`sibling_${i}`, '3', 'compound', 'other_base', 'shared_family')),
    row('parent_trick', '2', 'compound', 'grand_trick', 'parent_family'),
    row('grand_trick', '1', 'dex', 'grand_trick', 'grand_family'),
  ];

  it('the grandparent and parent rules are gated off once the family rule yields six', () => {
    const rows = gated(6);
    const rules = buildRelatedTricks(rows[0]!, rows).map(r => r.rule);
    expect(rules.filter(r => r === 'family')).toHaveLength(6);
    expect(rules).not.toContain('grandparent');
    expect(rules).not.toContain('parent');
  });

  it('the grandparent and parent rules fire while the family rule yields fewer than six', () => {
    const rows = gated(5);
    const result = buildRelatedTricks(rows[0]!, rows).map(r => `${r.rule}:${r.slug}`);
    expect(result).toContain('grandparent:grand_trick');
    expect(result).toContain('parent:parent_trick');
  });

  it('R4 (parent base trick): sparse-family compound surfaces both parent + grandparent', () => {
    // avalanche has trick_family = paradox-illusion (its own base_trick).
    // R1 (family=paradox-illusion) finds no other tricks (avalanche is the
    // only one in fixture). R3 finds the grandparent (illusion via
    // paradox-illusion → illusion). R4 finds the direct parent
    // (paradox-illusion). Pre-polish: 1 result; post-polish: 2 results.
    const result = buildRelatedTricks(pick('avalanche'), FIXTURE);
    expect(result.map(r => `${r.rule}:${r.slug}`)).toEqual([
      'grandparent:illusion',
      'parent:paradox_illusion',
    ]);
  });

  it('R4 does NOT duplicate when parent is already in R1 family list', () => {
    // For mirage-family compounds (paradox-mirage et al.) the parent is
    // already in the R1 result (same trick_family=mirage), so R4 must
    // skip to avoid duplication.
    const result = buildRelatedTricks(pick('atom_smasher'), FIXTURE);
    // atom-smasher's base_trick = mirage, same family, so mirage arrives once,
    // through the family rule, and the parent rule adds nothing.
    expect(result.filter(r => r.slug === 'mirage').map(r => r.rule)).toEqual(['family']);
    expect(result.map(r => r.rule)).not.toContain('parent');
  });

  it('hashtag derivation matches slugToHashtag (hyphens to underscores, # prefix)', () => {
    const result = buildRelatedTricks(pick('atomic_torque'), FIXTURE);
    const map = Object.fromEntries(result.map(r => [r.slug, r.hashtag]));
    expect(map['mobius']).toBe('#mobius');
    expect(map['atomic_butterfly']).toBe('#atomic_butterfly');
    expect(map['blurry_torque']).toBe('#blurry_torque');
    expect(map['osis']).toBe('#osis');
  });

  it('detailHref points to /freestyle/tricks/:slug', () => {
    const result = buildRelatedTricks(pick('mirage'), FIXTURE);
    expect(result[0]!.detailHref).toBe('/freestyle/tricks/paradox_mirage');
  });

  it('does not include the current trick in its own related list', () => {
    const result = buildRelatedTricks(pick('whirl'), FIXTURE);
    expect(result.find(r => r.slug === 'whirl')).toBeUndefined();
  });

  it('paradox-mirage: R1 + R2 mix, R1 first then R2', () => {
    const result = buildRelatedTricks(pick('paradox_mirage'), FIXTURE);
    // R1 family=mirage and R2 paradox-prefix peers in other families
    // (paradox-blender, paradox-drifter, paradox-whirl and the rest).
    const rules = result.map(r => r.rule);
    // R1 entries must all come before any R2 entry
    const lastFamilyIdx = rules.lastIndexOf('family');
    const firstPrefixIdx = rules.indexOf('modifier-prefix');
    expect(firstPrefixIdx).toBeGreaterThan(lastFamilyIdx);
  });

  it('returns empty when current row has no peers', () => {
    const lonely: FreestyleTrickRow = row('orphan', '1', 'dex', 'orphan', 'orphan');
    const result = buildRelatedTricks(lonely, [lonely]);
    expect(result).toEqual([]);
  });
});

describe('buildRelatedTricks — dex-kick group + kick/stall pairs (R0 overlay)', () => {
  // Local fixture: the seven 1-ADD dex-kicks plus the non-kick partners of the
  // four kick/stall counterpart pairs. Each kick sits in its own family/base,
  // so without the R0 neighborhood overlay nothing connects them.
  const KICKS: FreestyleTrickRow[] = [
    row('around_the_world_kick', '1', 'dex',      'around_the_world', 'around_the_world_kick'),
    row('pixie_kick',            '1', 'dex',      'pixie',            'pixie_kick'),
    row('fairy_kick',            '1', 'dex',      'fairy',            'fairy_kick'),
    row('orbit_kick',            '1', 'dex',      'orbit',            'orbit'),
    row('legover_kick',          '1', 'dex',      'legover',          'legover'),
    row('miraging_kick',         '1', 'dex',      'miraging_kick',    'miraging_kick'),
    row('illusioning_kick',      '1', 'dex',      'illusioning_kick', 'illusioning_kick'),
    row('clipper',               '1', 'body',     'clipper',          'clipper'),
    row('clipper_stall',         '2', 'surface',  'clipper_stall',    'clipper_stall'),
    row('around_the_world',      '2', 'dex',      'around_the_world', 'around_the_world'),
    row('mirage',                '2', 'dex',      'mirage',           'mirage'),
    row('butterfly',             '3', 'compound', 'butterfly',        'butterfly'),
    row('butterfly_kick',        '2', 'compound', 'butterfly',        'butterfly_kick'),
  ];
  const get = (slug: string): FreestyleTrickRow => {
    const r = KICKS.find(x => x.slug === slug);
    if (!r) throw new Error(`fixture missing: ${slug}`);
    return r;
  };

  it('clipper and clipper-stall are reciprocal neighbours', () => {
    expect(buildRelatedTricks(get('clipper'), KICKS).map(r => r.slug)).toContain('clipper_stall');
    expect(buildRelatedTricks(get('clipper_stall'), KICKS).map(r => r.slug)).toContain('clipper');
  });

  it('miraging-kick belongs to both the dex-kick group and the mirage pair', () => {
    const slugs = buildRelatedTricks(get('miraging_kick'), KICKS).map(r => r.slug);
    expect(slugs).toContain('mirage');                 // kick/stall pair
    expect(slugs).toContain('around_the_world_kick');  // dex-kick group
  });
});

describe('buildRelativeSideVariants', () => {
  // base + same-side + far trio, plus an unrelated trick that must not be pulled in.
  const TRIO: FreestyleTrickRow[] = [
    row('butterfly', '3', 'compound', 'butterfly', 'butterfly'),
    row('butterfly_same_side', '3', 'compound', 'butterfly', 'butterfly'),
    row('far_butterfly', '3', 'compound', 'butterfly', 'butterfly'),
    row('clipper', '2', 'compound', 'clipper', 'clipper'),
  ];

  it('groups base / same-side / far siblings sharing a stem, ordered base → same-side → far', () => {
    const result = buildRelativeSideVariants(pick2('butterfly', TRIO), TRIO);
    expect(result).not.toBeNull();
    expect(result!.variants.map(v => v.slug)).toEqual([
      'butterfly', 'butterfly_same_side', 'far_butterfly',
    ]);
    expect(result!.variants.map(v => v.side)).toEqual(['base', 'same-side', 'far']);
    // Each side reads differently on the card, whatever the wording.
    expect(new Set(result!.variants.map(v => v.sideLabel)).size).toBe(3);
    expect(result!.conceptsHref).toBe('/freestyle/concepts#term-same-side');
  });

  it('marks the current trick and never pulls in an unrelated stem', () => {
    const result = buildRelativeSideVariants(pick2('far_butterfly', TRIO), TRIO);
    expect(result!.variants.find(v => v.slug === 'far_butterfly')!.isCurrent).toBe(true);
    expect(result!.variants.find(v => v.slug === 'butterfly')!.isCurrent).toBe(false);
    expect(result!.variants.some(v => v.slug === 'clipper')).toBe(false);
  });

  it('handles the infix same-side form (surging-same-side-osis ↔ surging-osis)', () => {
    const rows: FreestyleTrickRow[] = [
      row('surging_osis', '4', 'compound', 'osis', 'osis'),
      row('surging_same_side_osis', '5', 'compound', 'osis', 'osis'),
    ];
    const result = buildRelativeSideVariants(pick2('surging_same_side_osis', rows), rows);
    expect(result!.variants.map(v => v.slug)).toEqual(['surging_osis', 'surging_same_side_osis']);
    expect(result!.variants.map(v => v.side)).toEqual(['base', 'same-side']);
  });

  it('returns null for a trick with no relative-side sibling', () => {
    expect(buildRelativeSideVariants(pick2('clipper', TRIO), TRIO)).toBeNull();
  });

  it('returns null when every sibling sharing the stem sits on the same side', () => {
    // Two members, one side: the group spans no second side to contrast.
    const rows: FreestyleTrickRow[] = [
      row('far_dyno', '3', 'compound', 'dyno', 'dyno'),
      row('dyno_op', '3', 'compound', 'dyno', 'dyno'),
    ];
    expect(buildRelativeSideVariants(rows[0]!, rows)).toBeNull();
  });

  it('excludes modifier-category rows from the group', () => {
    const rows: FreestyleTrickRow[] = [
      row('butterfly', '3', 'compound', 'butterfly', 'butterfly'),
      row('far_butterfly', '3', 'modifier', 'butterfly', 'butterfly'),
    ];
    expect(buildRelativeSideVariants(rows[0]!, rows)).toBeNull();
  });
});

function pick2(slug: string, rows: FreestyleTrickRow[]): FreestyleTrickRow {
  const r = rows.find(x => x.slug === slug);
  if (!r) throw new Error(`fixture missing ${slug}`);
  return r;
}
