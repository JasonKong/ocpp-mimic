/**
 * Fuzzing real stations with requests a CSMS may send (T145): payloads made
 * from OCA's own request schemas, so every one is valid, with random values.
 * A station must answer each, with an answer OCA's response schema accepts or
 * a CALLERROR that is not InternalError (a handler that threw), and stay
 * connected. FUZZ_RUNS and FUZZ_SEED change the number of cases and the seed.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MESSAGE_SETS, type Frame, type JsonObject, type OcppVersion } from '@ocpp-mimic/core';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBuiltinCsms, type BuiltinCsms } from './csms/builtin-csms.js';
import { createFleet, type Fleet } from './fleet.js';
import { loadOcaSchemas, OCA_SCHEMA_DIRS } from './oca-schemas.js';
import { BUILT_IN_PERSONAS_DIR, loadPersonas } from './personas.js';

const runs = Number(process.env.FUZZ_RUNS ?? 40);
const timeout = process.env.FUZZ_RUNS === undefined ? 120_000 : 3_600_000;
fc.configureGlobal({
  numRuns: runs,
  seed: process.env.FUZZ_SEED === undefined ? 20261129 : Number(process.env.FUZZ_SEED),
});

const SCENARIO_PERSONAS = fileURLToPath(new URL('../../../scenarios/personas/', import.meta.url));

/** Requests that reboot a station or move it elsewhere on purpose: tested by their own scenarios. */
const DISRUPTIVE = new Set([
  'Reset',
  'UpdateFirmware',
  'SignedUpdateFirmware',
  'PublishFirmware',
  'SetNetworkProfile',
  'CertificateSigned',
]);

type Schema = Record<string, unknown>;

/** Values a JSON schema accepts, kept small: strings of up to 20 characters, arrays of up to 3. */
function arbitraryOf(
  schema: Schema,
  definitions: Record<string, Schema>,
  depth = 0,
): fc.Arbitrary<unknown> {
  const ref = schema.$ref;
  if (typeof ref === 'string') {
    const target = definitions[ref.split('/').at(-1) ?? ''];
    return target === undefined ? fc.constant({}) : arbitraryOf(target, definitions, depth);
  }
  if (Array.isArray(schema.enum)) return fc.constantFrom(...(schema.enum as unknown[]));
  const type = schema.type;
  if (type === 'object' || schema.properties !== undefined) {
    const properties = (schema.properties ?? {}) as Record<string, Schema>;
    const required = new Set((schema.required ?? []) as string[]);
    // Deep down, only what is required, so the values stay finite.
    const keys = Object.keys(properties).filter((key) => depth < 6 || required.has(key));
    const model = Object.fromEntries(
      keys.map((key) => [key, arbitraryOf(properties[key] ?? {}, definitions, depth + 1)]),
    );
    return fc.record(model, { requiredKeys: keys.filter((key) => required.has(key)) });
  }
  if (type === 'array') {
    const min = Number(schema.minItems ?? 0);
    const max = Math.max(min, Math.min(Number(schema.maxItems ?? 3), 3));
    return fc.array(arbitraryOf((schema.items ?? {}) as Schema, definitions, depth + 1), {
      minLength: min,
      maxLength: max,
    });
  }
  if (type === 'string') {
    if (schema.format === 'date-time') {
      return fc
        .date({
          min: new Date('2020-01-01T00:00:00Z'),
          max: new Date('2035-01-01T00:00:00Z'),
          noInvalidDate: true,
        })
        .map((date) => date.toISOString());
    }
    const max = Math.min(Number(schema.maxLength ?? 20), 20);
    return fc.string({ minLength: Math.min(Number(schema.minLength ?? 0), max), maxLength: max });
  }
  if (type === 'integer') {
    return fc.integer({
      min: Number(schema.minimum ?? -1000),
      max: Number(schema.maximum ?? 100_000),
    });
  }
  if (type === 'number' && typeof schema.multipleOf === 'number') {
    // A multiple of the step, written as JSON would (OCA's limits: multipleOf 0.1).
    const step = schema.multipleOf;
    const decimals = String(step).split('.')[1]?.length ?? 0;
    return fc
      .integer({
        min: Math.ceil(Number(schema.minimum ?? -1e5) / step),
        max: Math.floor(Number(schema.maximum ?? 1e5) / step),
      })
      .map((k) => Number((k * step).toFixed(decimals)));
  }
  if (type === 'number') {
    return fc.double({
      min: Number(schema.minimum ?? -1e6),
      max: Number(schema.maximum ?? 1e6),
      noNaN: true,
      noDefaultInfinity: true,
    });
  }
  if (type === 'boolean') return fc.boolean();
  return fc.constant({});
}

/** OCA's request schema of an action, for a version. */
function requestSchema(version: OcppVersion, action: string): Schema | undefined {
  for (const dir of OCA_SCHEMA_DIRS[version]) {
    for (const name of version === '1.6' ? [`${action}.json`] : [`${action}Request.json`]) {
      try {
        return JSON.parse(readFileSync(join(dir, name), 'utf8')) as Schema;
      } catch {
        // Not in this directory.
      }
    }
  }
  return undefined;
}

/** Every request of a version's CSMS, as [action, payload], from OCA's schemas. */
function requests(version: OcppVersion): fc.Arbitrary<[string, JsonObject]> {
  const actions = MESSAGE_SETS[version].csmsActions.filter((a) => !DISRUPTIVE.has(a));
  const byAction = actions.flatMap((action) => {
    const schema = requestSchema(version, action);
    if (schema === undefined) return [];
    const definitions = (schema.definitions ?? {}) as Record<string, Schema>;
    return [
      arbitraryOf(schema, definitions).map(
        (p) => [action, p as JsonObject] as [string, JsonObject],
      ),
    ];
  });
  return fc.oneof(...byAction);
}

const STATIONS: { id: string; persona: string; version: OcppVersion }[] = [
  { id: 'FUZZ-16', persona: 'regression-1.6', version: '1.6' },
  { id: 'FUZZ-201', persona: 'regression-2.0.1', version: '2.0.1' },
  { id: 'FUZZ-21', persona: 'regression-2.1', version: '2.1' },
  { id: 'FUZZ-21-TARIFFS', persona: 'tariffs-2.1', version: '2.1' },
];

describe('stations under random CSMS requests', { timeout }, () => {
  let csms: BuiltinCsms;
  let fleet: Fleet;
  beforeAll(async () => {
    csms = await startBuiltinCsms();
    fleet = createFleet({
      personas: await loadPersonas([BUILT_IN_PERSONAS_DIR, SCENARIO_PERSONAS]),
      backoff: { initialDelayMs: 20, maxDelayMs: 100, factor: 2, jitter: 0 },
    });
    for (const station of STATIONS) {
      fleet.add({ id: station.id, persona: station.persona, csmsUrl: csms.url });
    }
  });
  afterAll(async () => {
    await fleet.shutdown();
    await csms.stop();
  });

  for (const station of STATIONS) {
    it(`${station.persona} answers every valid request and stays connected`, async () => {
      const schemas = loadOcaSchemas(OCA_SCHEMA_DIRS[station.version]);
      const connection = await csms.waitForConnection(station.id, 5000);
      await connection.waitForCall('BootNotification', 5000);
      let closed = false;
      void connection.closed.then(() => {
        closed = true;
      });
      await fc.assert(
        fc.asyncProperty(requests(station.version), async ([action, payload]) => {
          // Only what OCA's request schema accepts: the generator does not know every keyword.
          fc.pre(schemas.check(action, 'request', payload)?.length === 0);
          const answer: Frame = await connection.call(action, payload, 5000);
          if (answer.type === 3) {
            expect(schemas.check(action, 'response', answer.payload), `${action} answer`).toEqual(
              [],
            );
          } else if (answer.type === 4) {
            expect(answer.errorCode, `${action}: ${answer.errorDescription}`).not.toBe(
              'InternalError',
            );
          }
          expect(closed, `${action} closed the connection`).toBe(false);
        }),
      );
    });
  }
});
