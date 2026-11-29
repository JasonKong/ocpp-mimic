// Tests the conformance check: node --test tools/conformance.test.mjs
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkMatrix,
  matrixCases,
  personaVersions,
  renderMarkdown,
  scenarioInfo,
} from './conformance.mjs';

const versions = personaVersions([
  { persona: 'generic-1.6' },
  { persona: 'generic-2.0.1', ocpp: '2.0.1' },
  { persona: 'regression-2.0.1', extends: 'generic-2.0.1' },
  { persona: 'generic-2.1', ocpp: '2.1' },
]);

const scenarios = (text, file = 'scenarios/regression/a.yaml', suite = 'built-in CSMS') =>
  scenarioInfo([{ file, suite, text }], versions);

/** What a matrix finds in the scenarios, then what its check says. */
function check(matrix, version, docs) {
  const found = matrixCases(matrix, version, docs);
  const checked = checkMatrix(matrix, version, found.cases);
  return { problems: [...found.problems, ...checked.problems], rows: checked.rows };
}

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

  it('reads what each scenario names and which actions its steps use', () => {
    const { docs, problems } = scenarios(
      [
        'name: TC_B_01_CS and TC_B_01_CSMS Boot',
        'station: { id: A, persona: regression-2.0.1 }',
        'steps:',
        '  - expect: { sent: StatusNotification }',
        '  - csmsCall: { action: Reset, payload: { type: Immediate }, answer: { status: Accepted } }',
        '---',
        'name: No test case here',
        'station: { id: B, persona: generic-1.6 }',
        '---',
        'name: C18.FR.04 and C19 A card, canceled (not TC_C_19)',
        'stations: [{ id: C, persona: generic-2.1 }]',
      ].join('\n'),
    );
    assert.deepEqual(problems, []);
    assert.deepEqual(
      docs.map((d) => [d.label, d.version, d.testCases, d.useCases, d.actions]),
      [
        [
          'scenarios/regression/a.yaml#1',
          '2.0.1',
          [
            { id: 'TC_B_01', direction: 'cs' },
            { id: 'TC_B_01', direction: 'csms' },
          ],
          [],
          ['StatusNotification', 'Reset'],
        ],
        ['scenarios/regression/a.yaml#2', '1.6', [], [], []],
        ['scenarios/regression/a.yaml#3', '2.1', [], ['C18', 'C19'], []],
      ],
    );
  });

  it('reports a scenario that names a test case but whose OCPP version it cannot tell', () => {
    const { problems } = scenarios('name: TC_B_01_CS Boot\nstation: { id: A, persona: nobody }');
    assert.match(problems[0], /a\.yaml#1: cannot tell its OCPP version/);
  });

  it('passes a matrix whose covered cases have scenarios and whose others say why', () => {
    const { docs } = scenarios(
      'name: TC_B_01_CS Boot\nstation: { id: A, persona: regression-2.0.1 }',
    );
    const { problems, rows } = check(
      matrix({
        TC_B_01: {
          profile: 'Core',
          summary: 'Boot',
          cs: { requirement: 'M' },
          csms: { requirement: 'M', status: 'not-covered', why: 'later' },
        },
      }),
      '2.0.1',
      docs,
    );
    assert.deepEqual(problems, []);
    assert.equal(rows[0].cs.scenarios[0].label, 'scenarios/regression/a.yaml#1');
    assert.equal(rows[0].csms.status, 'not-covered');
  });

  it('fails a scenario naming a test case the matrix lacks, and a covered case that lost its scenario', () => {
    const { docs } = scenarios(
      'name: TC_B_02_CS Pending\nstation: { id: A, persona: regression-2.0.1 }',
    );
    const { problems } = check(
      matrix({ TC_B_01: { profile: 'Core', summary: 'Boot', cs: { requirement: 'M' } } }),
      '2.0.1',
      docs,
    );
    assert.deepEqual(problems, [
      'scenarios/regression/a.yaml#1 names TC_B_02_CS, which the 2.0.1 matrix does not have',
      'the 2.0.1 matrix: TC_B_01_CS is covered, but no 2.0.1 scenario covers it',
    ]);
  });

  it('ignores scenarios of other versions', () => {
    const { docs } = scenarios(
      'name: 2.1 TC_B_09_CS Set\nstation: { id: A, persona: generic-2.1 }',
    );
    assert.deepEqual(check(matrix({}), '2.0.1', docs).problems, []);
  });

  it('wants a why for every status but covered, and no scenario for not covered or out of scope', () => {
    const { docs } = scenarios(
      'name: TC_B_01_CS Boot\nstation: { id: A, persona: regression-2.0.1 }',
    );
    const { problems } = check(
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
      docs,
    );
    assert.deepEqual(problems, [
      'the 2.0.1 matrix: TC_B_01_CS is out of scope, but scenarios/regression/a.yaml#1 covers it',
      'the 2.0.1 matrix: TC_B_02_CS is partial and needs a why',
      'the 2.0.1 matrix: TC_B_02_CS is partial, but no 2.0.1 scenario covers it',
      'the 2.0.1 matrix: TC_B_03 has profile Elsewhere, not one of its profiles',
      'the 2.0.1 matrix: TC_B_03 needs a summary',
      'the 2.0.1 matrix: TC_B_03_CS needs a requirement: M, C or - (not in Part 5)',
      'the 2.0.1 matrix: TC_B_03_CS is covered, but no 2.0.1 scenario covers it',
      'the 2.0.1 matrix: TC_B_04 has neither direction, and no note to say why',
    ]);
  });

  it('covers a 2.1 use case by its id or by a 2.0.1 test case it lists', () => {
    const { docs } = scenarios(
      [
        'name: C25 A web payment',
        'station: { id: A, persona: generic-2.1 }',
        '---',
        'name: 2.1 TC_B_01_CS Boot',
        'station: { id: B, persona: generic-2.1 }',
        '---',
        'name: 2.1 TC_B_99_CS and Z01 Nothing listed',
        'station: { id: C, persona: generic-2.1 }',
      ].join('\n'),
    );
    const { problems, rows } = check(
      {
        version: '2.1',
        match: 'useCases',
        profiles: ['Provisioning', 'Authorization'],
        cases: {
          B01: { profile: 'Provisioning', summary: 'Boot', testCases: ['TC_B_01_CS'], cs: {} },
          C25: { profile: 'Authorization', summary: 'QR payment', cs: {} },
          C24: {
            profile: 'Authorization',
            summary: 'Stand-alone terminal',
            cs: { status: 'out-of-scope', why: 'not through the station' },
          },
        },
      },
      '2.1',
      docs,
    );
    // Z01 is no use case id (blocks run A to R), so only TC_B_99_CS is unknown.
    assert.deepEqual(problems, [
      'scenarios/regression/a.yaml#3 names TC_B_99_CS, which no use case of the 2.1 matrix lists',
    ]);
    assert.deepEqual(
      rows.map((r) => [r.id, r.cs.status, r.cs.scenarios.map((s) => s.label)]),
      [
        ['B01', 'covered', ['scenarios/regression/a.yaml#2']],
        ['C25', 'covered', ['scenarios/regression/a.yaml#1']],
        ['C24', 'out-of-scope', []],
      ],
    );
  });

  it('covers a 1.6 operation by the actions of scenarios, one direction per suite', () => {
    const steps = 'steps:\n  - csmsCall: { action: Reset, payload: { type: Soft } }\n';
    const station = 'station: { id: A, persona: generic-1.6 }\n';
    const docs = [
      ...scenarios(`name: Reset\n${station}${steps}`).docs,
      ...scenarios(
        `name: Reset at SteVe\n${station}steps:\n  - expect: { received: Reset }\n  - expect: { sent: Heartbeat }\n`,
        'scenarios/steve/b.yaml',
        'SteVe',
      ).docs,
      ...scenarios(`name: Elsewhere\n${station}${steps}`, 'scenarios/citrineos/c.yaml', 'CitrineOS')
        .docs,
    ];
    const { problems, rows } = check(
      {
        version: '1.6',
        match: 'operations',
        suites: { 'built-in CSMS': 'cs', SteVe: 'csms' },
        profiles: ['Core'],
        cases: { Reset: { profile: 'Core', summary: 'Restart', cs: {}, csms: {} } },
      },
      '1.6',
      docs,
    );
    assert.deepEqual(problems, [
      'scenarios/steve/b.yaml#1 uses Heartbeat, which the 1.6 matrix does not have for csms',
    ]);
    assert.deepEqual(
      rows[0].cs.scenarios.map((s) => s.label),
      ['scenarios/regression/a.yaml#1'],
    );
    assert.deepEqual(
      rows[0].csms.scenarios.map((s) => s.label),
      ['scenarios/steve/b.yaml#1'],
    );
  });

  it('counts the implemented profiles and lists the other test cases apart', () => {
    const { docs } = scenarios(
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
    const { rows } = check(m, '2.0.1', docs);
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
      /### 2\.0\.1: Outside these profiles[\s\S]*\| TC_C_14 \| Master pass group \(Not in Part 5\) \| - · covered/,
    );
  });

  it('writes a use case table without requirements, and only the directions a matrix has', () => {
    const md = renderMarkdown([
      {
        version: '2.1',
        match: 'useCases',
        source: 'Part 2',
        intro: 'By use case.',
        profiles: ['Authorization'],
        otherProfiles: [],
        rows: [
          {
            id: 'C25',
            profile: 'Authorization',
            summary: 'QR payment',
            cs: { status: 'covered', scenarios: [{ label: 'scenarios/regression/x.yaml#2' }] },
          },
        ],
      },
    ]);
    assert.match(md, /By use case\./);
    assert.match(md, /\| Profile \| Direction \| Use cases \|/);
    assert.match(md, /\| Use case \| Summary \| Charging station \|\n\| --- \| --- \| --- \|/);
    assert.match(md, /\| C25 \| QR payment \| covered: \[regression\/x\.yaml#2\]/);
  });
});
