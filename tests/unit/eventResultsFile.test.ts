/**
 * Reading an organizer's results file into what committing it would write:
 * the file is refused when it is not well formed as results, ties are shared
 * places that skip the places they take up, a name that matches no confirmed
 * registration is held until the organizer accepts that row by name only, a
 * name that matches several goes to the only one entered in that competition or
 * is refused naming its row, a competitor on two rows of a competition or a
 * place nobody holds is held until the organizer accepts it, and a division the
 * event did not advertise is written only once the organizer confirms it ran.
 */
import { describe, it, expect } from 'vitest';
import {
  foldName, readResultsFile, resultsFileTemplate, RESULTS_FILE_DAMAGED_TEXT, RESULTS_FILE_MAX_BYTES, RESULTS_FILE_MAX_ROWS,
  type ResultsCandidate, type ResultsDecisions, type ResultsEventDivision,
} from '../../src/services/eventResultsFile';

const SINGLES: ResultsEventDivision = { id: 'd-singles', name: 'Open Singles Footbag Net', teamType: 'singles', hasResults: false };
const DOUBLES: ResultsEventDivision = { id: 'd-doubles', name: 'Open Doubles Footbag Net', teamType: 'doubles', hasResults: false };
const ANNA: ResultsCandidate = { registrationId: 'r-anna', memberId: 'm-anna', displayName: 'Anna Ångström', historicalPersonId: 'hp-anna' };
const BEN: ResultsCandidate = { registrationId: 'r-ben', memberId: 'm-ben', displayName: 'Ben Ito', historicalPersonId: null };
const CARA: ResultsCandidate = { registrationId: 'r-cara', memberId: 'm-cara', displayName: 'Cara Diaz', historicalPersonId: null };

const NONE: ResultsDecisions = { ties: new Set(), newDivisions: new Set(), accepted: new Set() };
const HEADER = 'division,category,place,player,partner,score\n';

function read(body: string, decisions: Partial<ResultsDecisions> = {}, divisions = [SINGLES, DOUBLES]) {
  return readResultsFile(HEADER + body, divisions, [ANNA, BEN, CARA], { ...NONE, ...decisions });
}

describe('readResultsFile', () => {
  it('reads a clean file into its divisions with every competitor matched and nothing left to settle', () => {
    // A well-formed file must be committable at once, its rows grouped under the event's own divisions.
    const out = read('open singles footbag net,,2,Ben Ito,,21-15\nOpen Singles Footbag Net,,1,anna angstrom,,\n');
    expect(out.committable).toBe(true);
    expect(out.problems).toEqual([]);
    expect(out.rowCount).toBe(2);
    const [group] = out.groups;
    expect(group.divisionId).toBe('d-singles');
    expect(group.placements.map((p) => [p.place, p.competitors[0].match?.memberId, p.score])).toEqual([
      [1, 'm-anna', null], [2, 'm-ben', '21-15'],
    ]);
  });

  it('names the advertised divisions the file carries no rows for, without refusing it', () => {
    // A sanctioned event owes every division's results; the organizer must be told which are missing.
    const out = read('Open Singles Footbag Net,,1,Ben Ito,,\n');
    expect(out.committable).toBe(true);
    expect(out.missingDivisions).toEqual(['Open Doubles Footbag Net']);
  });

  it('refuses a repeated place until the organizer declares it a tie', () => {
    // Two entries at one place with no tie declared is how a typo in the place column looks.
    const body = 'Open Singles Footbag Net,,1,Anna Ångström,,\nOpen Singles Footbag Net,,1,Ben Ito,,\n';
    const undeclared = read(body);
    expect(undeclared.committable).toBe(false);
    expect(undeclared.groups[0].repeatedPlaces).toEqual([{ place: 1, tieKey: `${foldName(SINGLES.name)}|1`, declared: false }]);
    const declared = read(body, { ties: new Set([`${foldName(SINGLES.name)}|1`]) });
    expect(declared.committable).toBe(true);
    expect(declared.groups[0].placements.every((p) => p.isTie)).toBe(true);
  });

  it('refuses a declared tie followed by a place the tie took up', () => {
    // Two tied at 1st take 1st and 2nd, so the next entry is 3rd; a 2nd means a wrong place somewhere.
    const tie = new Set([`${foldName(SINGLES.name)}|1`]);
    const body = (next: number) =>
      `Open Singles Footbag Net,,1,Anna Ångström,,\nOpen Singles Footbag Net,,1,Ben Ito,,\nOpen Singles Footbag Net,,${next},Cara Diaz,,\n`;
    expect(read(body(2), { ties: tie }).committable).toBe(false);
    expect(read(body(3), { ties: tie }).committable).toBe(true);
  });

  it('does not call a competition with a granted exception missing', () => {
    // Defect caught: the organizer is told results are still owed for a
    // competition an administrator has already excused.
    const body = 'Open Singles Footbag Net,,1,Ben Ito,,\n';
    expect(read(body, {}, [SINGLES, { ...DOUBLES, isExcused: true }]).missingDivisions).toEqual([]);
    expect(read(body, {}, [SINGLES, { ...DOUBLES, isExcused: false }]).missingDivisions).toEqual([DOUBLES.name]);
  });

  describe('two registrants who share a name', () => {
    const entered = (c: ResultsCandidate, ...ids: string[]): ResultsCandidate => ({ ...c, enteredDivisionIds: new Set(ids) });
    const BEN2: ResultsCandidate = { ...BEN, registrationId: 'r-ben2', memberId: 'm-ben2' };
    const place = (people: ResultsCandidate[], row = 'Open Singles Footbag Net,,1,Ben Ito,,\n') =>
      readResultsFile(HEADER + row, [SINGLES, DOUBLES], people, NONE);

    it('resolves to the only one of them entered in that competition', () => {
      // Defect caught: an organizer whose registrations already say who
      // competed can never publish the result.
      const out = place([entered(BEN, DOUBLES.id), entered(BEN2, SINGLES.id)]);
      expect(out.problems).toEqual([]);
      expect(out.groups[0].placements[0].competitors[0].match?.memberId).toBe('m-ben2');
    });

    it('stays refused when neither or both of them entered it, or the event does not list the competition', () => {
      // Defect caught: a placing is linked to whichever namesake is read first.
      const neither = [entered(BEN, DOUBLES.id), BEN2];
      const both = [entered(BEN, SINGLES.id), entered(BEN2, SINGLES.id)];
      for (const [why, people] of Object.entries({ neither, both })) {
        const out = place(people);
        expect(out.committable, why).toBe(false);
        expect(out.unmatched, why).toEqual([]);
        expect(out.groups[0].placements[0].competitors[0].match, why).toBeNull();
        expect(out.problems.join(' '), why).toContain('row 2 (Ben Ito)');
      }
      const unlisted = place([entered(BEN, SINGLES.id), BEN2], 'Shred 30,freestyle,1,Ben Ito,,\n');
      expect(unlisted.groups[0].placements[0].competitors[0].match).toBeNull();
    });
  });

  describe('a competitor on more than one row of a competition', () => {
    const TWICE = 'Open Singles Footbag Net,,1,Anna Ångström,,\nOpen Singles Footbag Net,,2,anna angstrom,,\n';

    it('is held until the organizer accepts it, and nothing is accepted by default', () => {
      // Defect caught: a copying slip publishes one person at two places
      // unseen, or a result that really is so can never be published.
      const held = read(TWICE);
      expect(held.committable).toBe(false);
      expect(held.repeatedCompetitors).toHaveLength(1);
      expect(held.repeatedCompetitors[0]).toMatchObject({ name: 'Anna Ångström', division: SINGLES.name, lines: [2, 3], accepted: false });
      expect(held.problems.join(' ')).toContain(`Anna Ångström in ${SINGLES.name} (rows 2 and 3)`);
      const accepted = read(TWICE, { accepted: new Set([held.repeatedCompetitors[0].key]) });
      expect(accepted.committable).toBe(true);
      expect(accepted.groups[0].placements.map((p) => p.competitors[0].match?.memberId)).toEqual(['m-anna', 'm-anna']);
    });

    it('does not carry an acceptance over to a file whose rows or places changed', () => {
      // Defect caught: a tick for one file publishes a repeat the organizer never saw.
      const key = read(TWICE).repeatedCompetitors[0].key;
      const threeRows = `${TWICE}Open Singles Footbag Net,,3,Anna Ångström,,\n`;
      const otherPlaces = TWICE.replace(',2,anna', ',1,anna');
      const otherRows = TWICE.replace('\n', '\nOpen Singles Footbag Net,,3,Cara Diaz,,\n');
      const otherPerson = TWICE.replace('Anna Ångström', 'Ben Ito').replace('anna angstrom', 'Ben Ito');
      for (const body of [threeRows, otherPlaces, otherRows, otherPerson]) {
        expect(read(body, { accepted: new Set([key]) }).repeatedCompetitors.map((r) => r.accepted), body).toEqual([false]);
      }
    });

    it('covers two unregistered people sharing a name, whose name ticks do not settle it', () => {
      // Defect caught: an unregistered name placed twice slips through on the
      // ticks that only say the name is not registered.
      const body = 'Open Singles Footbag Net,,1,Dana Walkup,,\nOpen Singles Footbag Net,,2,Dana Walkup,,\n';
      const names = read(body).unmatched.map((u) => u.key);
      const held = read(body, { accepted: new Set(names) });
      expect(held.committable).toBe(false);
      expect(held.repeatedCompetitors.map((r) => r.lines)).toEqual([[2, 3]]);
      expect(read(body, { accepted: new Set([...names, held.repeatedCompetitors[0].key]) }).committable).toBe(true);
    });

    it('flags a doubles player with two partners, and nobody placed once in each of two competitions', () => {
      // Defect caught: a second doubles row hides behind a different partner,
      // or everyone who played two competitions needs a tick.
      const doubles = 'Open Doubles Footbag Net,,1,Anna Ångström,Ben Ito,\nOpen Doubles Footbag Net,,2,Cara Diaz,Anna Ångström,\n';
      expect(read(doubles).repeatedCompetitors.map((r) => r.name)).toEqual(['Anna Ångström']);
      const apart = 'Open Singles Footbag Net,,1,Anna Ångström,,\nOpen Doubles Footbag Net,,1,Anna Ångström,Ben Ito,\n';
      expect(read(apart).committable).toBe(true);
    });
  });

  describe('places nobody holds', () => {
    const at = (...places: number[]) => places
      .map((p, i) => `Open Singles Footbag Net,,${p},${['Anna Ångström', 'Ben Ito', 'Cara Diaz'][i]},,\n`).join('');

    it('holds each run of them until the organizer accepts that run', () => {
      // Defect caught: a mistyped place publishes a winner and a seventh with
      // nobody told, or results that really are partial can never go out.
      const held = read(at(1, 7));
      expect(held.committable).toBe(false);
      expect(held.missingPlaces.map((g) => [g.division, g.from, g.to, g.accepted])).toEqual([[SINGLES.name, 2, 6, false]]);
      expect(held.problems.join(' ')).toContain('places 2 to 6');
      expect(read(at(1, 7), { accepted: new Set([held.missingPlaces[0].key]) }).committable).toBe(true);
      // The tick is for that run: a file missing other places, or the same
      // ones in another competition, asks again.
      const inDoubles = 'Open Doubles Footbag Net,,1,Anna Ångström,Ben Ito,\nOpen Doubles Footbag Net,,7,Cara Diaz,Dana Walkup,\n';
      const names = read(inDoubles).unmatched.map((u) => u.key);
      for (const body of [at(1, 5), at(1, 2, 7), inDoubles]) {
        expect(read(body, { accepted: new Set([held.missingPlaces[0].key, ...names]) }).committable, body).toBe(false);
      }
    });

    it('asks once for each run, a missing first place included', () => {
      // Defect caught: a file with no winner passes, or one tick hides a second gap.
      const out = read(at(2, 4));
      expect(out.missingPlaces.map((g) => [g.from, g.to])).toEqual([[1, 1], [3, 3]]);
      expect(read(at(2, 4), { accepted: new Set([out.missingPlaces[0].key]) }).committable).toBe(false);
    });

    it('does not count the places a tie takes up', () => {
      // Defect caught: every declared tie asks the organizer for a second tick.
      const ties = new Set([`${foldName(SINGLES.name)}|1`]);
      const afterTie = read(at(1, 1, 3), { ties });
      expect(afterTie.missingPlaces).toEqual([]);
      expect(afterTie.committable).toBe(true);
      expect(read(at(1, 1, 4), { ties }).missingPlaces.map((g) => [g.from, g.to])).toEqual([[3, 3]]);
    });
  });

  it('holds a name that matches no registration until the organizer accepts that row, and accepts none by default', () => {
    // Defect caught: an unregistered name is published unseen, or a careless
    // Publish lets it through without the organizer choosing it.
    const body = 'Open Singles Footbag Net,,1,Dana Walkup,,\nOpen Singles Footbag Net,,2,Anna Ångström,,\n';
    const first = read(body);
    expect(first.committable).toBe(false);
    expect(first.unmatched).toEqual([{ key: `2|${foldName('Dana Walkup')}`, line: 2, name: 'Dana Walkup', accepted: false }]);
    expect(first.acceptedCount).toBe(0);
    expect(first.problems.join(' ')).toContain('row 2 (Dana Walkup)');
    expect(first.problems.join(' ')).not.toContain('row 3');
    const accepted = read(body, { accepted: new Set([first.unmatched[0].key]) });
    expect(accepted.committable).toBe(true);
    expect(accepted.problems).toEqual([]);
    expect(accepted.acceptedCount).toBe(1);
    const [dana, anna] = accepted.groups[0].placements.map((p) => p.competitors[0]);
    expect(dana).toEqual({ name: 'Dana Walkup', match: null, accepted: true });
    expect(anna).toMatchObject({ accepted: false, match: { memberId: 'm-anna' } });
  });

  it('refuses a name that matches more than one registration even when an acceptance is posted for it', () => {
    // Defect caught: a crafted acceptance lets a result through that cannot
    // say which of two members it belongs to.
    const twins = [ANNA, BEN, { ...BEN, registrationId: 'r-ben2', memberId: 'm-ben2' }];
    const out = readResultsFile(
      `${HEADER}Open Singles Footbag Net,,1,Ben Ito,,\nOpen Singles Footbag Net,,2,Anna Ångström,,\n`,
      [SINGLES], twins, { ...NONE, accepted: new Set([`2|${foldName('Ben Ito')}`]) },
    );
    expect(out.committable).toBe(false);
    expect(out.unmatched).toEqual([]);
    expect(out.acceptedCount).toBe(0);
    expect(out.groups[0].placements[0].competitors[0]).toEqual({ name: 'Ben Ito', match: null, accepted: false });
    expect(out.problems.join(' ')).toContain('row 2 (Ben Ito)');
  });

  it('accepts only the row and name a decision names: a decision for another row or another name accepts nothing', () => {
    // Defect caught: a tick meant for one row lands on another, or survives
    // an edited file whose row now names someone else.
    const body = 'Open Singles Footbag Net,,1,Dana Walkup,,\nOpen Singles Footbag Net,,2,Eli Walkup,,\n';
    const wrongRow = read(body, { accepted: new Set([`3|${foldName('Dana Walkup')}`]) });
    expect(wrongRow.committable).toBe(false);
    expect(wrongRow.acceptedCount).toBe(0);
    const wrongName = read(body, { accepted: new Set([`2|${foldName('Eli Walkup')}`]) });
    expect(wrongName.acceptedCount).toBe(0);
    const oneOfTwo = read(body, { accepted: new Set([`2|${foldName('Dana Walkup')}`]) });
    expect(oneOfTwo.committable).toBe(false);
    expect(oneOfTwo.unmatched.map((u) => u.accepted)).toEqual([true, false]);
    expect(oneOfTwo.problems.join(' ')).toContain('row 3 (Eli Walkup)');
    expect(oneOfTwo.problems.join(' ')).not.toContain('row 2 (Dana Walkup)');
    // The fold keeps a re-cased name in the same row accepted.
    expect(read(body.replace('Dana Walkup', 'dana  walkup'), { accepted: new Set([`2|${foldName('Dana Walkup')}`]) }).acceptedCount).toBe(1);
  });

  it('flags an unmatched doubles partner with a decision of its own, apart from the matched player', () => {
    // Defect caught: accepting a doubles row by name strips the registered
    // player's member link, or a partner slips through on the player's match.
    const body = 'Open Doubles Footbag Net,,1,Anna Ångström,Pat Partner,\n';
    const held = read(body, {}, [DOUBLES]);
    expect(held.committable).toBe(false);
    expect(held.unmatched.map((u) => u.key)).toEqual([`2|${foldName('Pat Partner')}`]);
    expect(held.problems.join(' ')).toContain('row 2 (Pat Partner)');
    const ok = read(body, { accepted: new Set([`2|${foldName('Pat Partner')}`]) }, [DOUBLES]);
    expect(ok.committable).toBe(true);
    expect(ok.groups[0].placements[0].competitors.map((c) => [c.match?.memberId ?? null, c.accepted])).toEqual([
      ['m-anna', false], [null, true],
    ]);
  });

  it('holds a division the event did not advertise until the organizer confirms it ran, and needs its category', () => {
    // A division name typed wrong must not silently create a new division on the event.
    const noCategory = read('Shred 30,,1,Anna Ångström,,\n');
    expect(noCategory.unknownDivisions).toEqual([]);
    expect(noCategory.committable).toBe(false);
    const body = 'Shred 30,X-Square,1,Anna Ångström,,\n';
    const unconfirmed = read(body);
    expect(unconfirmed.unknownDivisions).toEqual([{ key: 'shred 30', name: 'Shred 30', confirmed: false }]);
    expect(unconfirmed.committable).toBe(false);
    const confirmed = read(body, { newDivisions: new Set(['shred 30']) });
    expect(confirmed.committable).toBe(true);
    expect(confirmed.groups[0]).toMatchObject({ divisionId: null, category: 'x_square', teamType: 'singles' });
  });

  it('refuses rows added to a division that already has results', () => {
    // A second upload must not double a division's placings; corrections are an administrator's.
    const out = read('Open Singles Footbag Net,,1,Anna Ångström,,\n', {}, [{ ...SINGLES, hasResults: true }, DOUBLES]);
    expect(out.committable).toBe(false);
  });

  it('requires a partner in a doubles division and refuses one in a singles division', () => {
    // A doubles placing recorded with one name loses a competitor's result.
    expect(read('Open Doubles Footbag Net,,1,Anna Ångström,,\n').committable).toBe(false);
    expect(read('Open Singles Footbag Net,,1,Anna Ångström,Ben Ito,\n').committable).toBe(false);
    const ok = read('Open Doubles Footbag Net,,1,Anna Ångström,Ben Ito,\n', {}, [DOUBLES]);
    expect(ok.committable).toBe(true);
    expect(ok.groups[0].placements[0].competitors.map((c) => c.match?.memberId)).toEqual(['m-anna', 'm-ben']);
  });

  describe('a doubles pair whose registrations do not name each other', () => {
    const entered = (c: ResultsCandidate, partnerId: string | null): ResultsCandidate =>
      ({ ...c, partnerByDivision: new Map([[DOUBLES.id, partnerId]]) });
    const ROW = `${HEADER}Open Doubles Footbag Net,,1,Ben Ito,Anna Ångström,\n`;
    const KEY = `pair|2|${foldName('Ben Ito')}|${foldName('Anna Ångström')}`;
    const readPair = (candidates: ResultsCandidate[], accepted: string[] = [], text = ROW) =>
      readResultsFile(text, [SINGLES, DOUBLES], candidates, { ...NONE, accepted: new Set(accepted) });

    it('is held until the organizer accepts that row, and then keeps both players\' member links', () => {
      // Defect caught: the organizer cannot publish who really played, a
      // mismatch is published unseen, or accepting it costs a player their link.
      const people = [entered(ANNA, null), entered(BEN, 'm-anna')];
      const held = readPair(people);
      expect(held.committable).toBe(false);
      expect(held.unpaired).toEqual([{ key: KEY, line: 2, names: ['Ben Ito', 'Anna Ångström'], accepted: false }]);
      expect(held.problems.join(' ')).toContain('row 2 (Ben Ito and Anna Ångström)');
      const accepted = readPair(people, [KEY]);
      expect(accepted.committable).toBe(true);
      expect(accepted.unpaired.map((u) => u.accepted)).toEqual([true]);
      expect(accepted.groups[0].placements[0].competitors.map((c) => c.match?.memberId)).toEqual(['m-ben', 'm-anna']);
      // Nobody was accepted without a registration, so that count stays zero.
      expect(accepted.acceptedCount).toBe(0);
    });

    it('is flagged whenever either entry in that division names someone else or the other player has none', () => {
      // Defect caught: two players each properly paired with somebody else are
      // published as a pair with nobody told.
      const eachPairedElsewhere = [entered(ANNA, 'm-cara'), entered(BEN, 'm-dan')];
      const onlyOneEntered = [entered(ANNA, 'm-ben'), BEN];
      const oneNamesAnother = [entered(ANNA, 'm-ben'), entered(BEN, 'm-cara')];
      for (const [why, people] of Object.entries({ eachPairedElsewhere, onlyOneEntered, oneNamesAnother })) {
        expect(readPair(people).unpaired.length, why).toBe(1);
      }
    });

    it('is not flagged when the entries name each other, or when neither entered that division', () => {
      // Defect caught: a good pair needs a needless tick, or a whole division
      // folded into another on the day needs one per row.
      const matched = [entered(ANNA, 'm-ben'), entered(BEN, 'm-anna')];
      for (const [why, people] of Object.entries({ matched, neither: [ANNA, BEN] })) {
        const out = readPair(people);
        expect(out.unpaired, why).toEqual([]);
        expect(out.committable, why).toBe(true);
      }
      // The flag is per division: the same registrant placing in singles is fine.
      expect(readPair([entered(ANNA, null)], [], `${HEADER}Open Singles Footbag Net,,1,Anna Ångström,,\n`).committable).toBe(true);
    });

    it('takes an acceptance for that row and that pair only', () => {
      // Defect caught: a tick for one pair publishes another, or survives an
      // edited file whose row now names a different pair.
      const people = [entered(ANNA, null), entered(BEN, null), entered(CARA, null)];
      expect(readPair(people, [KEY.replace('pair|2', 'pair|3')]).committable).toBe(false);
      expect(readPair(people, [KEY], ROW.replace('Ben Ito', 'Cara Diaz')).committable).toBe(false);
      const twoRows = `${ROW}Open Doubles Footbag Net,,2,Cara Diaz,Anna Ångström,\n`;
      expect(readPair(people, [KEY], twoRows).unpaired.map((u) => u.accepted)).toEqual([true, false]);
    });

    it('never stands in for accepting an unregistered name, whose own acceptance settles the row', () => {
      // Defect caught: a pair tick lets an unregistered name through, or one
      // row asks the organizer for two ticks.
      const people = [entered(ANNA, 'm-cara')];
      const held = readPair(people, [KEY]);
      expect(held.committable).toBe(false);
      expect(held.unpaired).toEqual([]);
      expect(readPair(people, [`2|${foldName('Ben Ito')}`]).committable).toBe(true);
    });

    it('refuses one registered player named as both halves, whatever is ticked', () => {
      // Defect caught: a copying slip publishes one person as their own
      // partner, unseen or through the pair tick meant for a real pair.
      const row = `${HEADER}Open Singles Footbag Net,,1,Anna Ångström,,\nOpen Singles Footbag Net,,2,Ben Ito,,\n`
        + 'Open Doubles Footbag Net,,1,Ben Ito,ben  ito,\n';
      const tick = `pair|4|${foldName('Ben Ito')}|${foldName('Ben Ito')}`;
      const inDivision = [ANNA, entered(BEN, 'm-anna')];
      const lookingInDivision = [ANNA, entered(BEN, null)];
      for (const [why, people] of Object.entries({ inDivision, lookingInDivision, notInDivision: [ANNA, BEN] })) {
        for (const accepted of [[], [tick, `4|${foldName('Ben Ito')}`]]) {
          const out = readPair(people, accepted, row);
          expect(out.problems, why).toEqual(['Row 4 names Ben Ito as both the player and the partner. Correct the file and check again.']);
          expect(out.unpaired, why).toEqual([]);
          expect(out.committable, why).toBe(false);
        }
      }
    });

    it('still takes two unregistered people who share a name, once the organizer accepts it', () => {
      // Defect caught: a pair of namesakes who really played can never be published.
      const row = `${HEADER}Open Doubles Footbag Net,,1,Kim Lee,Kim Lee,\n`;
      expect(readPair([ANNA, BEN], [], row).committable).toBe(false);
      const out = readPair([ANNA, BEN], [`2|${foldName('Kim Lee')}`], row);
      expect(out.problems).toEqual([]);
      expect(out.committable).toBe(true);
    });
  });

  it('refuses a row with no place or a place that is not a whole number from 1', () => {
    for (const place of ['', '0', '1st', '2.5']) {
      expect(read(`Open Singles Footbag Net,,${place},Anna Ångström,,\n`).committable, place).toBe(false);
    }
  });

  it('refuses the whole file for a cell a spreadsheet would run as a formula', () => {
    // A formula stored as a name would run in whoever opens the results later.
    const out = read('Open Singles Footbag Net,,1,=HYPERLINK("x"),,\n');
    expect(out.fileErrors).toHaveLength(1);
    expect(out.groups).toEqual([]);
    expect(out.committable).toBe(false);
  });

  it('refuses a formula hidden behind an invisible character or a tag', () => {
    // The hidden character is removed before the name is kept, so the formula would be stored bare.
    for (const hidden of ['\u202E', '\u0001', '<b>']) {
      const out = read(`Open Singles Footbag Net,,1,${hidden}=SUM(A1),,\n`);
      expect(out.fileErrors, JSON.stringify(hidden)).toHaveLength(1);
    }
  });

  it('reads a file under the blank template\'s header the same as one under the division and category header', () => {
    // An organizer who fills in the downloaded blank file would otherwise be
    // refused for missing columns, or have the sport of an unlisted contest ignored.
    const body = 'Open Singles Footbag Net,,1,Anna Ångström,,\nMixed Footbag Net,net,1,Ben Ito,Cara Diaz,\n';
    const decisions = { ...NONE, newDivisions: new Set([foldName('Mixed Footbag Net')]) };
    const fromTemplate = readResultsFile(resultsFileTemplate() + body, [SINGLES, DOUBLES], [ANNA, BEN, CARA], decisions);
    const fromOldHeader = readResultsFile(HEADER + body, [SINGLES, DOUBLES], [ANNA, BEN, CARA], decisions);
    expect(fromTemplate.fileErrors).toEqual([]);
    expect(fromTemplate.problems).toEqual([]);
    expect(fromTemplate.groups.map((g) => [g.divisionId, g.category])).toEqual([['d-singles', null], [null, 'net']]);
    expect(fromTemplate).toEqual(fromOldHeader);
  });

  it('refuses a file saved in an encoding other than UTF-8, offering no damaged name to accept', () => {
    // Defect caught: a spreadsheet's plain CSV turns each accented letter into
    // the replacement character, and the damaged name can be accepted and published.
    const body = 'Open Singles Footbag Net,,1,Anna Ångström,,\n';
    const asRead = (text: string) => Buffer.from(text, 'latin1').toString('utf8');
    const out = read(asRead(body), { accepted: new Set([`2|${foldName(asRead('Anna Ångström'))}`]) });
    expect(out.fileErrors).toEqual([RESULTS_FILE_DAMAGED_TEXT]);
    expect(out.unmatched).toEqual([]);
    expect(out.committable).toBe(false);
    expect(read(body).committable).toBe(true);
  });

  it('refuses a file missing a required column, or with no result rows', () => {
    expect(readResultsFile('division,player\nNet,Anna\n', [SINGLES], [], NONE).fileErrors).toHaveLength(1);
    expect(readResultsFile(HEADER, [SINGLES], [], NONE).fileErrors).toHaveLength(1);
  });

  it('accepts a file at the size and row limits and refuses one past them', () => {
    // Pinned from both sides: the limit itself is accepted, one past it is refused.
    const rows = (n: number) => Array.from({ length: n }, (_, i) => `Open Singles Footbag Net,,${i + 1},P${i},,`).join('\n');
    expect(readResultsFile(HEADER + rows(RESULTS_FILE_MAX_ROWS), [SINGLES], [], NONE).fileErrors).toEqual([]);
    expect(readResultsFile(HEADER + rows(RESULTS_FILE_MAX_ROWS + 1), [SINGLES], [], NONE).fileErrors).toHaveLength(1);
    const exact = HEADER + 'Open Singles Footbag Net,,1,Anna,,' + 'x'.repeat(RESULTS_FILE_MAX_BYTES - HEADER.length - 'Open Singles Footbag Net,,1,Anna,,'.length);
    expect(Buffer.byteLength(exact)).toBe(RESULTS_FILE_MAX_BYTES);
    expect(readResultsFile(exact, [SINGLES], [], NONE).fileErrors.join()).not.toMatch(/KB/);
    expect(readResultsFile(`${exact}x`, [SINGLES], [], NONE).fileErrors.join()).toMatch(/KB/);
  });
});
