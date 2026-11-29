// Checks the conformance matrices (conformance/*.yaml) against the scenarios
// and writes docs/conformance.md from them.
//
//   node tools/conformance.mjs           check, then write docs/conformance.md
//   node tools/conformance.mjs --check   check, and that docs/conformance.md is up to date
//
// A matrix lists what to cover, each entry with ocpp-mimic's own summary and,
// per direction (`cs`: ocpp-mimic is the charging station under test; `csms`:
// ocpp-mimic plays the station against a CSMS), a status. A direction without
// a status is covered: a scenario of the matrix's OCPP version must cover it.
// Any other status needs a reason. A matrix's `match` says how scenarios cover
// its entries:
//
// - `testCases` (OCPP 2.0.1): entries are OCA test cases (`TC_B_01`), and a
//   scenario covers one by naming it with its direction (`TC_B_01_CS`). Each
//   direction has Part 5's requirement: M, C, or `-` for one Part 5 omits.
// - `useCases` (OCPP 2.1, whose test cases OCA has not published): entries are
//   use cases (`C25`), covered by a scenario that names the use case, or names
//   one of the 2.0.1 test cases the entry lists under `testCases` (`TC_B_01_CS`).
// - `operations` (OCPP 1.6): entries are operations (`RemoteStartTransaction`),
//   covered by a scenario whose steps send, expect or answer the message; the
//   matrix's `suites` say which direction each scenario suite covers.
//
// A scenario that names a test case or use case the matrix lacks, or uses an
// operation it lacks, fails the check. `profiles` are counted in the report;
// `otherProfiles` hold entries outside them that scenarios cover anyway.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// The yaml package the engine depends on; the tools have no dependencies of their own.
const YAML = createRequire(join(root, 'packages/engine/package.json'))('yaml');

export const MATRICES = [
  { file: 'conformance/ocpp16.yaml', version: '1.6' },
  { file: 'conformance/ocpp201.yaml', version: '2.0.1' },
  { file: 'conformance/ocpp21.yaml', version: '2.1' },
];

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
const DIRECTION_KEYS = ['cs', 'csms'];
const TEST_CASE = /\bTC_[A-Z]_\d+_(?:CSMS|CS)\b/g;
// `TC_B_12_CS to TC_B_14_CS` names the test cases between too.
const TEST_CASE_RANGE = /\bTC_([A-Z])_(\d+)_(CSMS|CS) to TC_\1_(\d+)_\3\b/g;
// A use case id (C25), alone or with a requirement (C18.FR.04); not part of a test case id.
const USE_CASE = /(?<![A-Za-z0-9_])([A-R]\d{2})(?:\.FR\.\d+)?(?![A-Za-z0-9_])/g;
const ACTION = /^[A-Z][A-Za-z0-9]+$/;
const ACTION_KEYS = new Set(['sent', 'received', 'action']);

const MODES = {
  testCases: {
    id: /^TC_[A-Z]_\d+$/,
    entry: 'test case',
    name: (id, key) => `${id}_${key.toUpperCase()}`,
    titles: { cs: 'Charging station (`_CS`)', csms: 'CSMS (`_CSMS`)' },
    labels: { cs: '`_CS`', csms: '`_CSMS`' },
  },
  useCases: {
    id: /^[A-R]\d{2}$/,
    entry: 'use case',
    name: (id, key) => `${id} (${key})`,
    titles: { cs: 'Charging station', csms: 'CSMS' },
    labels: { cs: 'Charging station', csms: 'CSMS' },
  },
  operations: {
    id: ACTION,
    entry: 'operation',
    name: (id, key) => `${id} (${key})`,
    titles: { cs: 'Charge point', csms: 'Central system' },
    labels: { cs: 'Charge point', csms: 'Central system' },
  },
};
const modeOf = (matrix) => MODES[matrix.match ?? 'testCases'];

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

/** The OCPP actions a scenario's steps send, expect or answer. */
function actionsOf(steps) {
  const found = new Set();
  const walk = (value) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === 'object') {
      for (const [key, inner] of Object.entries(value)) {
        if (ACTION_KEYS.has(key) && typeof inner === 'string' && ACTION.test(inner)) {
          found.add(inner);
        } else walk(inner);
      }
    }
  };
  walk(steps);
  return [...found];
}

/**
 * Every scenario with its OCPP version (its first station's persona), label
 * (`<file>#<n>`, as the runner reports it), the test cases and use cases its
 * name carries and the actions its steps use.
 */
export function scenarioInfo(files, versions) {
  const docs = [];
  const problems = [];
  for (const { file, suite, text } of files) {
    YAML.parseAllDocuments(text).forEach((doc, index) => {
      const scenario = doc.toJS() ?? {};
      const name = typeof scenario.name === 'string' ? scenario.name : '';
      const testCases = [...new Set(name.match(TEST_CASE) ?? [])].map((id) => {
        const [, base, suffix] = /^(TC_[A-Z]_\d+)_(CSMS|CS)$/.exec(id);
        return { id: base, direction: suffix.toLowerCase() };
      });
      // The ones between the ends of a range: those the matrix lacks are no error.
      for (const [, letter, from, suffix, to] of name.matchAll(TEST_CASE_RANGE)) {
        const width = from.length;
        for (let n = Number(from) + 1; n < Number(to); n += 1) {
          const id = `TC_${letter}_${String(n).padStart(width, '0')}`;
          const direction = suffix.toLowerCase();
          if (!testCases.some((t) => t.id === id && t.direction === direction)) {
            testCases.push({ id, direction, inRange: true });
          }
        }
      }
      const useCases = [...new Set([...name.matchAll(USE_CASE)].map((m) => m[1]))];
      const label = `${file}#${index + 1}`;
      const station = scenario.station ?? scenario.stations?.[0];
      const version = versions.get(station?.persona);
      if (version === undefined) {
        if (testCases.length > 0 || useCases.length > 0) {
          problems.push(`${label}: cannot tell its OCPP version (persona ${station?.persona})`);
        }
        return;
      }
      docs.push({ label, suite, version, testCases, useCases, actions: actionsOf(scenario.steps) });
    });
  }
  return { docs, problems };
}

/** What each scenario of the matrix's version covers, by the matrix's `match`; and what it lacks. */
export function matrixCases(matrix, version, docs) {
  const entries = matrix.cases ?? {};
  const where = `the ${version} matrix`;
  const cases = [];
  const problems = [];
  const add = (doc, id, direction) =>
    cases.push({ id, direction, label: doc.label, suite: doc.suite });
  for (const doc of docs.filter((d) => d.version === version)) {
    const tc = (t) => `${t.id}_${t.direction.toUpperCase()}`;
    switch (matrix.match ?? 'testCases') {
      case 'testCases':
        for (const t of doc.testCases) {
          if (entries[t.id]?.[t.direction] !== undefined) add(doc, t.id, t.direction);
          else if (!t.inRange) {
            problems.push(`${doc.label} names ${tc(t)}, which ${where} does not have`);
          }
        }
        break;
      case 'useCases':
        for (const id of doc.useCases) {
          if (entries[id]?.cs === undefined) {
            problems.push(`${doc.label} names ${id}, which ${where} does not have`);
          } else add(doc, id, 'cs');
        }
        for (const t of doc.testCases) {
          const listing = Object.entries(entries).filter(([, e]) =>
            (e.testCases ?? []).includes(tc(t)),
          );
          if (listing.length === 0 && !t.inRange) {
            problems.push(`${doc.label} names ${tc(t)}, which no use case of ${where} lists`);
          }
          for (const [id, entry] of listing) {
            if (entry[t.direction] === undefined) {
              problems.push(
                `${doc.label} names ${tc(t)}, but ${id} has no ${t.direction} direction`,
              );
            } else add(doc, id, t.direction);
          }
        }
        break;
      case 'operations': {
        const direction = matrix.suites?.[doc.suite];
        if (direction === undefined) break;
        for (const action of doc.actions) {
          if (entries[action]?.[direction] === undefined) {
            problems.push(
              `${doc.label} uses ${action}, which ${where} does not have for ${direction}`,
            );
          } else add(doc, action, direction);
        }
        break;
      }
      default:
        problems.push(`${where}: match ${matrix.match} is not testCases, useCases or operations`);
        return { cases, problems };
    }
  }
  // One case per scenario and direction, even when a scenario covers it twice.
  const seen = new Set();
  const unique = cases.filter((c) => {
    const key = `${c.id} ${c.direction} ${c.label}`;
    return seen.has(key) ? false : seen.add(key);
  });
  return { cases: unique, problems };
}

/** Checks a matrix against what the scenarios cover; the rows for the report. */
export function checkMatrix(matrix, version, cases) {
  const problems = [];
  const mode = modeOf(matrix);
  if (mode === undefined) return { problems: [], rows: [] };
  const where = `the ${version} matrix`;
  const profiles = [...(matrix.profiles ?? []), ...(matrix.otherProfiles ?? [])];
  const entries = matrix.cases ?? {};
  const requirements = (matrix.match ?? 'testCases') === 'testCases';
  const rows = [];
  for (const [id, entry] of Object.entries(entries)) {
    if (!mode.id.test(id)) problems.push(`${where}: ${id} is not a ${mode.entry} id`);
    if (!profiles.includes(entry.profile)) {
      problems.push(`${where}: ${id} has profile ${entry.profile}, not one of its profiles`);
    }
    if (typeof entry.summary !== 'string' || entry.summary === '') {
      problems.push(`${where}: ${id} needs a summary`);
    }
    const row = { id, profile: entry.profile, summary: entry.summary, note: entry.note };
    for (const key of DIRECTION_KEYS) {
      const direction = entry[key];
      if (direction === undefined) continue;
      const name = mode.name(id, key);
      const scenarios = cases.filter((c) => c.id === id && c.direction === key);
      const status = direction.status ?? 'covered';
      if (requirements && !['M', 'C', '-'].includes(direction.requirement)) {
        problems.push(`${where}: ${name} needs a requirement: M, C or - (not in Part 5)`);
      }
      if (!STATUSES.includes(status)) problems.push(`${where}: ${name} has status ${status}`);
      if (status !== 'covered' && !direction.why) {
        problems.push(`${where}: ${name} is ${STATUS_TEXT[status] ?? status} and needs a why`);
      }
      if ((status === 'covered' || status === 'partial') && scenarios.length === 0) {
        problems.push(
          `${where}: ${name} is ${STATUS_TEXT[status]}, but no ${version} scenario covers it`,
        );
      }
      if ((status === 'not-covered' || status === 'out-of-scope') && scenarios.length > 0) {
        problems.push(
          `${where}: ${name} is ${STATUS_TEXT[status]}, but ${scenarios.map((s) => s.label).join(', ')} covers it`,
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
  const status = STATUS_TEXT[direction.status];
  const head =
    direction.requirement === undefined ? status : `${direction.requirement} · ${status}`;
  const scenarios = direction.scenarios.map(
    (s) => `[${s.label.replace(/^scenarios\//, '')}](../${s.label.replace(/#\d+$/, '')})`,
  );
  const tail = [...scenarios, ...(direction.why ? [cell(direction.why)] : [])];
  return tail.length === 0 ? head : `${head}: ${tail.join(', ')}`;
}

/** docs/conformance.md: per version, counts by profile and status, then a table per profile. */
export function renderMarkdown(results) {
  const lines = [
    '# Conformance',
    '',
    '<!-- Generated by `node tools/conformance.mjs` from `conformance/*.yaml`. Do not edit by hand. -->',
    '',
    "How much of OCPP ocpp-mimic covers. For OCPP 2.0.1 the measure is OCA's test cases (Part 6) in the certification profiles ocpp-mimic implements (Part 5); for 2.1, whose test cases OCA has not published, the use cases of each functional block; for 1.6, the operations of each feature profile. Every entry has ocpp-mimic's own one-line summary; OCA's text stays in OCA's documents.",
    '',
    '- **Charging station** (`_CS`, charge point): ocpp-mimic is the station under test, and the built-in CSMS plays the test tool.',
    "- **CSMS** (`_CSMS`, central system): ocpp-mimic plays the test tool's station against a CSMS: the built-in CSMS, CitrineOS or SteVe.",
    '- **covered**: a scenario follows it; **partial**: one follows part of it; **not covered** and **out of scope** say why.',
    '',
  ];
  for (const result of results) {
    const { version, source, intro, profiles, otherProfiles, rows } = result;
    const mode = MODES[result.match ?? 'testCases'];
    const keys = DIRECTION_KEYS.filter((key) => rows.some((r) => r[key] !== undefined));
    lines.push(`## OCPP ${version}`, '', `From ${source}.`, '');
    if (intro) lines.push(intro.trim(), '');
    lines.push(
      `| Profile | Direction | ${mode.entry[0].toUpperCase()}${mode.entry.slice(1)}s | Covered | Partial | Not covered | Out of scope |`,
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
      for (const key of keys) {
        const [total, ...statuses] = count(profile, key);
        if (total === 0 && profile !== undefined) continue;
        const name = profile ?? '**All**';
        lines.push(`| ${name} | ${mode.labels[key]} | ${total} | ${statuses.join(' | ')} |`);
      }
    }
    const sections = [
      ...profiles.map((profile) => ({ title: profile, profiles: [profile] })),
      ...(otherProfiles.length > 0
        ? [{ title: 'Outside these profiles', profiles: otherProfiles, other: true }]
        : []),
    ];
    for (const section of sections) {
      const inSection = rows.filter((r) => section.profiles.includes(r.profile));
      if (inSection.length === 0) continue;
      lines.push('', `### ${version}: ${section.title}`, '');
      if (section.other) {
        lines.push(
          'Entries of other profiles that scenarios follow anyway. They are not counted above.',
          '',
        );
      }
      lines.push(
        `| ${mode.entry[0].toUpperCase()}${mode.entry.slice(1)} | Summary | ${keys.map((k) => mode.titles[k]).join(' | ')} |`,
        `| --- | --- | ${keys.map(() => '---').join(' | ')} |`,
      );
      for (const row of inSection) {
        const base = section.other ? `${row.summary} (${row.profile})` : row.summary;
        const summary = row.note ? `${base} (${row.note})` : base;
        lines.push(
          `| ${row.id} | ${cell(summary)} | ${keys.map((k) => directionCell(row[k])).join(' | ')} |`,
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
  const { docs, problems } = scenarioInfo(files, versions);
  const results = [];
  for (const { file, version } of MATRICES) {
    const matrix = YAML.parse(readFileSync(join(root, file), 'utf8'));
    if (String(matrix.version) !== version) {
      problems.push(`${file}: version ${matrix.version}, not ${version}`);
    }
    const found = matrixCases(matrix, version, docs);
    const checked = checkMatrix(matrix, version, found.cases);
    problems.push(...found.problems, ...checked.problems);
    results.push({
      version,
      match: matrix.match,
      source: matrix.source,
      intro: matrix.intro,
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
  for (const { version, rows } of results) {
    const directions = rows.flatMap((row) => [row.cs, row.csms]).filter(Boolean);
    const covered = directions.filter((d) => d.status === 'covered').length;
    console.log(`OCPP ${version}: ${covered} of ${directions.length} covered`);
  }
  console.log(`${check ? 'Checked' : 'Wrote'} ${relative(root, out)}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
