// Tests the conformance check: node --test tools/conformance.test.mjs
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkMatrix, personaVersions, renderMarkdown, scenarioCases } from './conformance.mjs';

const versions = personaVersions([
  { persona: 'generic-1.6' },
  { persona: 'generic-2.0.1', ocpp: '2.0.1' },
  { persona: 'regression-2.0.1', extends: 'generic-2.0.1' },
  { persona: 'generic-2.1', ocpp: '2.1' },
]);

const scenarios = (text, file = 'scenarios/regression/a.yaml') =>
  scenarioCases([{ file, suite: 'built-in CSMS', text }], versions);

const matrix = (cases) => ({
  version: '2.0.1',
  profiles: ['Core'],
  otherProfiles: ['Not in Part 5'],
  cases,
});

describe('the conformance check', () => {
  it('takes a persona version through extends, and 1.6 when none is named', () => {
    assert.equal(versions.get('regression-2.0.1'), '2.0.1');
    assert.equal(versions.get('generic-1.6'), '1.6');
    assert.equal(versions.get('generic-2.1'), '2.1');
  });

  it('finds the test cases a scenario names, with its version and label', () => {
    const { cases, problems } = scenarios(
      [
        'name: TC_B_01_CS and TC_B_01_CSMS Boot',
        'station: { id: A, persona: regression-2.0.1 }',
        '---',
        'name: No test case here',
        'station: { id: B, persona: generic-1.6 }',
        '---',
        'name: 2.1 TC_B_01_CS Boot',
        'stations: [{ id: C, persona: generic-2.1 }]',
      ].join('\n'),
    );
    assert.deepEqual(problems, []);
    assert.deepEqual(
      cases.map((c) => `${c.id}_${c.direction} ${c.version} ${c.label}`),
      [
        'TC_B_01_cs 2.0.1 scenarios/regression/a.yaml#1',
        'TC_B_01_csms 2.0.1 scenarios/regression/a.yaml#1',
        'TC_B_01_cs 2.1 scenarios/regression/a.yaml#3',
      ],
    );
  });

  it('reports a scenario whose OCPP version it cannot tell', () => {
    const { problems } = scenarios('name: TC_B_01_CS Boot\nstation: { id: A, persona: nobody }');
    assert.match(problems[0], /a\.yaml#1: cannot tell its OCPP version/);
  });

  it('passes a matrix whose covered cases have scenarios and whose others say why', () => {
    const { cases } = scenarios(
      'name: TC_B_01_CS Boot\nstation: { id: A, persona: regression-2.0.1 }',
    );
    const { problems, rows } = checkMatrix(
      matrix({
        TC_B_01: {
          profile: 'Core',
          summary: 'Boot',
          cs: { requirement: 'M' },
          csms: { requirement: 'M', status: 'not-covered', why: 'later' },
        },
      }),
      '2.0.1',
      cases,
    );
    assert.deepEqual(problems, []);
    assert.equal(rows[0].cs.scenarios[0].label, 'scenarios/regression/a.yaml#1');
    assert.equal(rows[0].csms.status, 'not-covered');
  });

  it('fails a scenario naming a test case the matrix lacks, and a covered case that lost its scenario', () => {
    const { cases } = scenarios(
      'name: TC_B_02_CS Pending\nstation: { id: A, persona: regression-2.0.1 }',
    );
    const { problems } = checkMatrix(
      matrix({ TC_B_01: { profile: 'Core', summary: 'Boot', cs: { requirement: 'M' } } }),
      '2.0.1',
      cases,
    );
    assert.deepEqual(problems, [
      'scenarios/regression/a.yaml#1 names TC_B_02_CS, which the 2.0.1 matrix does not have',
      'the 2.0.1 matrix: TC_B_01_CS is covered, but no 2.0.1 scenario names it',
    ]);
  });

  it('ignores scenarios of other versions', () => {
    const { cases } = scenarios(
      'name: 2.1 TC_B_09_CS Set\nstation: { id: A, persona: generic-2.1 }',
    );
    const { problems } = checkMatrix(matrix({}), '2.0.1', cases);
    assert.deepEqual(problems, []);
  });

  it('wants a why for every status but covered, and no scenario for not covered or out of scope', () => {
    const { cases } = scenarios(
      'name: TC_B_01_CS Boot\nstation: { id: A, persona: regression-2.0.1 }',
    );
    const { problems } = checkMatrix(
      matrix({
        TC_B_01: {
          profile: 'Core',
          summary: 'Boot',
          cs: { requirement: 'M', status: 'out-of-scope', why: 'x' },
        },
        TC_B_02: {
          profile: 'Core',
          summary: 'Pending',
          cs: { requirement: 'C', status: 'partial' },
        },
        TC_B_03: { profile: 'Elsewhere', summary: '', cs: { requirement: 'X' } },
        TC_B_04: { profile: 'Core', summary: 'Nothing' },
      }),
      '2.0.1',
      cases,
    );
    assert.deepEqual(problems, [
      'the 2.0.1 matrix: TC_B_01_CS is out of scope, but scenarios/regression/a.yaml#1 names it',
      'the 2.0.1 matrix: TC_B_02_CS is partial and needs a why',
      'the 2.0.1 matrix: TC_B_02_CS is partial, but no 2.0.1 scenario names it',
      'the 2.0.1 matrix: TC_B_03 has profile Elsewhere, not one of its profiles',
      'the 2.0.1 matrix: TC_B_03 needs a summary',
      'the 2.0.1 matrix: TC_B_03_CS needs a requirement: M, C or - (not in Part 5)',
      'the 2.0.1 matrix: TC_B_03_CS is covered, but no 2.0.1 scenario names it',
      'the 2.0.1 matrix: TC_B_04 has neither direction, and no note to say why',
    ]);
  });

  it('counts the implemented profiles and lists the other test cases apart', () => {
    const { cases } = scenarios(
      'name: TC_B_01_CS and TC_C_14_CS Boot\nstation: { id: A, persona: regression-2.0.1 }',
    );
    const m = matrix({
      TC_B_01: {
        profile: 'Core',
        summary: 'Boot \\ | accepted',
        cs: { requirement: 'M' },
        csms: { requirement: 'M', status: 'not-covered', why: 'later' },
      },
      TC_C_14: { profile: 'Not in Part 5', summary: 'Master pass group', cs: { requirement: '-' } },
    });
    const { rows } = checkMatrix(m, '2.0.1', cases);
    const md = renderMarkdown([
      {
        version: '2.0.1',
        source: 'Part 5',
        profiles: ['Core'],
        otherProfiles: ['Not in Part 5'],
        rows,
      },
    ]);
    assert.match(md, /\| Core \| `_CS` \| 1 \| 1 \| 0 \| 0 \| 0 \|/);
    assert.match(md, /\| \*\*All\*\* \| `_CSMS` \| 1 \| 0 \| 0 \| 1 \| 0 \|/);
    assert.match(
      md,
      /\| TC_B_01 \| Boot \\\\ \\\| accepted \| M · covered: \[regression\/a\.yaml#1\]\(\.\.\/scenarios\/regression\/a\.yaml\) \| M · not covered: later \|/,
    );
    assert.match(
      md,
      /### Outside these profiles[\s\S]*\| TC_C_14 \| Master pass group \(Not in Part 5\) \| - · covered/,
    );
  });
});
