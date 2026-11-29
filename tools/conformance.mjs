// Checks the conformance matrices (conformance/*.yaml) against the scenarios
// and writes docs/conformance.md from them.
//
//   node tools/conformance.mjs           check, then write docs/conformance.md
//   node tools/conformance.mjs --check   check, and that docs/conformance.md is up to date
//
// A matrix lists OCA's test cases by id, each with ocpp-mimic's own summary and,
// per direction (`cs`: ocpp-mimic is the charging station under test; `csms`:
// ocpp-mimic plays the station against a CSMS), OCA's requirement and a status.
// A direction without a status is covered: a scenario of the matrix's OCPP
// version must name it (`TC_B_01_CS`, `TC_B_01_CSMS`). Any other status needs
// a reason. A scenario that names a test case the matrix lacks fails the check.
// `profiles` are the certification profiles ocpp-mimic implements, counted in
// the report; `otherProfiles` hold the test cases outside them that scenarios
// follow anyway. Requirement `-` marks a direction Part 5 does not list.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// The yaml package the engine depends on; the tools have no dependencies of their own.
const YAML = createRequire(join(root, 'packages/engine/package.json'))('yaml');

export const MATRICES = [{ file: 'conformance/ocpp201.yaml', version: '2.0.1' }];

/** The scenario suites, with the CSMS each runs against. */
export const SUITES = [
  { dir: 'scenarios/regression', against: 'built-in CSMS' },
  { dir: 'scenarios/citrineos', against: 'CitrineOS' },
  { dir: 'scenarios/steve', against: 'SteVe' },
];

export const PERSONA_DIRS = ['packages/engine/personas', 'scenarios/personas'];

export const STATUSES = ['covered', 'partial', 'not-covered', 'out-of-scope'];
const STATUS_TEXT = {
  covered: 'covered',
  partial: 'partial',
  'not-covered': 'not covered',
  'out-of-scope': 'out of scope',
};
const DIRECTIONS = [
  { key: 'cs', suffix: 'CS', title: 'Charging station (`_CS`)' },
  { key: 'csms', suffix: 'CSMS', title: 'CSMS (`_CSMS`)' },
];
const TEST_CASE = /\bTC_[A-Z]_\d+_(?:CSMS|CS)\b/g;
const ID = /^TC_[A-Z]_\d+$/;

/** Each persona's OCPP version, following `extends`; a persona that names none is 1.6. */
export function personaVersions(personas) {
  const byName = new Map(personas.map((p) => [p.persona, p]));
  const versions = new Map();
  const resolve = (name, seen = new Set()) => {
    const persona = byName.get(name);
    if (persona === undefined || seen.has(name)) return undefined;
    seen.add(name);
    if (persona.ocpp !== undefined) return String(persona.ocpp);
    return persona.extends === undefined ? '1.6' : resolve(persona.extends, seen);
  };
  for (const name of byName.keys()) versions.set(name, resolve(name));
  return versions;
}

/**
 * The test cases each scenario names, with the scenario's OCPP version (its
 * first station's persona) and label (`<file>#<n>`, as the runner reports it).
 */
export function scenarioCases(files, versions) {
  const cases = [];
  const problems = [];
  for (const { file, suite, text } of files) {
    YAML.parseAllDocuments(text).forEach((doc, index) => {
      const scenario = doc.toJS() ?? {};
      const name = typeof scenario.name === 'string' ? scenario.name : '';
      const ids = [...new Set(name.match(TEST_CASE) ?? [])];
      if (ids.length === 0) return;
      const label = `${file}#${index + 1}`;
      const station = scenario.station ?? scenario.stations?.[0];
      const version = versions.get(station?.persona);
      if (version === undefined) {
        problems.push(`${label}: cannot tell its OCPP version (persona ${station?.persona})`);
        return;
      }
      for (const id of ids) {
        const [, base, suffix] = /^(TC_[A-Z]_\d+)_(CSMS|CS)$/.exec(id);
        cases.push({ id: base, direction: suffix.toLowerCase(), version, label, suite });
      }
    });
  }
  return { cases, problems };
}

/** Checks a matrix against the scenarios of its version; the rows for the report. */
export function checkMatrix(matrix, version, cases) {
  const problems = [];
  const where = `the ${version} matrix`;
  const profiles = [...(matrix.profiles ?? []), ...(matrix.otherProfiles ?? [])];
  const entries = matrix.cases ?? {};
  const mine = cases.filter((c) => c.version === version);
  for (const c of mine) {
    if (entries[c.id]?.[c.direction] === undefined) {
      problems.push(
        `${c.label} names ${c.id}_${c.direction.toUpperCase()}, which ${where} does not have`,
      );
    }
  }
  const rows = [];
  for (const [id, entry] of Object.entries(entries)) {
    if (!ID.test(id)) problems.push(`${where}: ${id} is not a test case id`);
    if (!profiles.includes(entry.profile)) {
      problems.push(`${where}: ${id} has profile ${entry.profile}, not one of its profiles`);
    }
    if (typeof entry.summary !== 'string' || entry.summary === '') {
      problems.push(`${where}: ${id} needs a summary`);
    }
    const row = { id, profile: entry.profile, summary: entry.summary, note: entry.note };
    for (const { key, suffix } of DIRECTIONS) {
      const direction = entry[key];
      if (direction === undefined) continue;
      const name = `${id}_${suffix}`;
      const scenarios = mine.filter((c) => c.id === id && c.direction === key);
      const status = direction.status ?? 'covered';
      if (!['M', 'C', '-'].includes(direction.requirement)) {
        problems.push(`${where}: ${name} needs a requirement: M, C or - (not in Part 5)`);
      }
      if (!STATUSES.includes(status)) problems.push(`${where}: ${name} has status ${status}`);
      if (status !== 'covered' && !direction.why) {
        problems.push(`${where}: ${name} is ${STATUS_TEXT[status] ?? status} and needs a why`);
      }
      if ((status === 'covered' || status === 'partial') && scenarios.length === 0) {
        problems.push(
          `${where}: ${name} is ${STATUS_TEXT[status]}, but no ${version} scenario names it`,
        );
      }
      if ((status === 'not-covered' || status === 'out-of-scope') && scenarios.length > 0) {
        problems.push(
          `${where}: ${name} is ${STATUS_TEXT[status]}, but ${scenarios.map((s) => s.label).join(', ')} names it`,
        );
      }
      row[key] = { requirement: direction.requirement, status, why: direction.why, scenarios };
    }
    if (row.cs === undefined && row.csms === undefined && !entry.note) {
      problems.push(`${where}: ${id} has neither direction, and no note to say why`);
    }
    rows.push(row);
  }
  return { problems, rows };
}

/** Text for a table cell: backslashes, then pipes, escaped. */
const cell = (text) => String(text).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');

function directionCell(direction) {
  if (direction === undefined) return '';
  const head = `${direction.requirement} · ${STATUS_TEXT[direction.status]}`;
  const scenarios = direction.scenarios.map(
    (s) => `[${s.label.replace(/^scenarios\//, '')}](../${s.label.replace(/#\d+$/, '')})`,
  );
  const tail = [...scenarios, ...(direction.why ? [cell(direction.why)] : [])];
  return tail.length === 0 ? head : `${head}: ${tail.join(', ')}`;
}

/** docs/conformance.md: counts by profile and status, then a table per profile. */
export function renderMarkdown(results) {
  const lines = [
    '# Conformance',
    '',
    '<!-- Generated by `node tools/conformance.mjs` from `conformance/*.yaml`. Do not edit by hand. -->',
    '',
    "How much of OCPP ocpp-mimic covers, measured by OCA's test cases (OCPP Part 6) in the certification profiles it implements (Part 5). Each test case is named by its id with ocpp-mimic's own one-line summary; OCA's test case text stays in OCA's documents.",
    '',
    '- **`_CS`**: ocpp-mimic is the charging station under test, and the built-in CSMS plays the test tool.',
    "- **`_CSMS`**: ocpp-mimic plays the test tool's charging station against a CSMS: the built-in CSMS or CitrineOS.",
    '- **M** or **C**: mandatory or conditional for that profile in Part 5; **-**: a direction Part 5 does not list, which the counts leave out.',
    '- **covered**: a scenario that runs in CI follows the test case; **partial**: one follows part of it; **not covered** and **out of scope** say why.',
    '',
  ];
  for (const { version, source, profiles, otherProfiles, rows } of results) {
    lines.push(`## OCPP ${version}`, '', `From ${source}.`, '');
    lines.push(
      '| Profile | Direction | Test cases | Covered | Partial | Not covered | Out of scope |',
      '| --- | --- | ---: | ---: | ---: | ---: | ---: |',
    );
    const count = (profile, key) => {
      const directions = rows
        .filter((r) => profile === undefined || r.profile === profile)
        .filter((r) => profiles.includes(r.profile))
        .map((r) => r[key])
        .filter((d) => d !== undefined && d.requirement !== '-');
      const by = (status) => directions.filter((d) => d.status === status).length;
      return [directions.length, ...STATUSES.map(by)];
    };
    for (const profile of [...profiles, undefined]) {
      for (const { key, suffix } of DIRECTIONS) {
        const [total, ...statuses] = count(profile, key);
        const name = profile ?? '**All**';
        lines.push(`| ${name} | \`_${suffix}\` | ${total} | ${statuses.join(' | ')} |`);
      }
    }
    const sections = [
      ...profiles.map((profile) => ({ title: profile, profiles: [profile] })),
      ...(otherProfiles.length > 0
        ? [{ title: 'Outside these profiles', profiles: otherProfiles, other: true }]
        : []),
    ];
    for (const section of sections) {
      lines.push('', `### ${section.title}`, '');
      if (section.other) {
        lines.push(
          'Test cases of other profiles, or not in Part 5, that scenarios follow anyway. They are not counted above.',
          '',
        );
      }
      lines.push(
        `| Test case | Summary | ${DIRECTIONS.map((d) => d.title).join(' | ')} |`,
        '| --- | --- | --- | --- |',
      );
      for (const row of rows.filter((r) => section.profiles.includes(r.profile))) {
        const base = section.other ? `${row.summary} (${row.profile})` : row.summary;
        const summary = row.note ? `${base} (${row.note})` : base;
        lines.push(
          `| ${row.id} | ${cell(summary)} | ${DIRECTIONS.map((d) => directionCell(row[d.key])).join(' | ')} |`,
        );
      }
    }
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

const yamlFiles = (dir) =>
  readdirSync(join(root, dir))
    .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
    .sort()
    .map((f) => join(dir, f));

function main() {
  const check = process.argv.includes('--check');
  const personas = PERSONA_DIRS.flatMap(yamlFiles).map((f) =>
    YAML.parse(readFileSync(join(root, f), 'utf8')),
  );
  const versions = personaVersions(personas);
  const files = SUITES.flatMap(({ dir, against }) =>
    yamlFiles(dir).map((file) => ({
      file,
      suite: against,
      text: readFileSync(join(root, file), 'utf8'),
    })),
  );
  const { cases, problems } = scenarioCases(files, versions);
  const results = [];
  for (const { file, version } of MATRICES) {
    const matrix = YAML.parse(readFileSync(join(root, file), 'utf8'));
    if (String(matrix.version) !== version)
      problems.push(`${file}: version ${matrix.version}, not ${version}`);
    const checked = checkMatrix(matrix, version, cases);
    problems.push(...checked.problems);
    results.push({
      version,
      source: matrix.source,
      profiles: matrix.profiles ?? [],
      otherProfiles: matrix.otherProfiles ?? [],
      rows: checked.rows,
    });
  }
  const out = join(root, 'docs/conformance.md');
  const markdown = renderMarkdown(results);
  if (check) {
    let current = '';
    try {
      current = readFileSync(out, 'utf8');
    } catch {
      // missing: reported below
    }
    if (current !== markdown) {
      problems.push(`${relative(root, out)} is out of date: run node tools/conformance.mjs`);
    }
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  if (!check) writeFileSync(out, markdown);
  const directions = results.flatMap((r) =>
    r.rows.flatMap((row) => [row.cs, row.csms]).filter(Boolean),
  );
  const covered = directions.filter((d) => d.status === 'covered').length;
  console.log(
    `${check ? 'Checked' : 'Wrote'} ${relative(root, out)}: ${covered} of ${directions.length} test case directions covered`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
