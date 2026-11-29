/**
 * The Open Charge Alliance's official JSON Schemas, shipped unchanged (see
 * `oca-schemas/README.md` for sources and licence) and used as a second check
 * next to core's own message definitions: OCPP 1.6 in `oca-schemas/ocpp16/`
 * (draft-04), the Security Whitepaper's in `oca-schemas/ocpp16-security/`
 * (draft-06), OCPP 2.0.1 in `oca-schemas/ocpp201/` and OCPP 2.1 in
 * `oca-schemas/ocpp21/` (both draft-06). Action names overlap between the
 * versions, so each version gets its own set.
 *
 * The files are read as data and handed to a generic validator for their
 * draft. Nothing is generated from them, and they must never be edited.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import AjvModule from 'ajv';
import AjvDraft04Module from 'ajv-draft-04';
import addFormatsModule from 'ajv-formats';

export const OCA_SCHEMAS_DIR = fileURLToPath(new URL('../oca-schemas/ocpp16/', import.meta.url));
export const OCA_SECURITY_SCHEMAS_DIR = fileURLToPath(
  new URL('../oca-schemas/ocpp16-security/', import.meta.url),
);
export const OCA_OCPP201_SCHEMAS_DIR = fileURLToPath(
  new URL('../oca-schemas/ocpp201/', import.meta.url),
);
export const OCA_OCPP21_SCHEMAS_DIR = fileURLToPath(
  new URL('../oca-schemas/ocpp21/', import.meta.url),
);

/** The schema directories of each OCPP version. */
export const OCA_SCHEMA_DIRS = {
  '1.6': [OCA_SCHEMAS_DIR, OCA_SECURITY_SCHEMAS_DIR],
  '2.0.1': [OCA_OCPP201_SCHEMAS_DIR],
  '2.1': [OCA_OCPP21_SCHEMAS_DIR],
} as const satisfies Record<string, readonly string[]>;

export type PayloadKind = 'request' | 'response';

export interface OcaSchemas {
  /** Actions with an official schema, for example `BootNotification`. */
  readonly actions: readonly string[];
  /**
   * Problems the official schema finds in `payload`, as `$.path: message`
   * lines; empty when it passes, undefined when the action has no schema.
   */
  check(action: string, kind: PayloadKind, payload: unknown): string[] | undefined;
}

interface AjvError {
  instancePath: string;
  message?: string;
  params: Record<string, unknown>;
}
interface ValidateFunction {
  (data: unknown): boolean;
  errors?: AjvError[] | null;
}
interface AjvInstance {
  compile(schema: object): ValidateFunction;
  addMetaSchema(schema: object): unknown;
}
type AjvConstructor = new (options: Record<string, unknown>) => AjvInstance;

// Both packages are CommonJS with a `default` property; NodeNext sees the module object.
const unwrap = <T>(module: unknown): T => ((module as { default?: T }).default ?? module) as T;
const AjvDraft04 = unwrap<AjvConstructor>(AjvDraft04Module);
const Ajv = unwrap<AjvConstructor>(AjvModule);
const DRAFT_06 = 'http://json-schema.org/draft-06/schema#';
const addFormats = unwrap<(ajv: AjvInstance) => void>(addFormatsModule);

/** `/meterValue/0/timestamp` → `$.meterValue[0].timestamp`, the path style core uses. */
function jsonPath(pointer: string): string {
  return pointer
    .split('/')
    .slice(1)
    .reduce(
      (path, segment) => (/^\d+$/.test(segment) ? `${path}[${segment}]` : `${path}.${segment}`),
      '$',
    );
}

function describe(error: AjvError): string {
  const extra =
    error.params.additionalProperty !== undefined
      ? ` (${String(error.params.additionalProperty)})`
      : Array.isArray(error.params.allowedValues)
        ? ` (${error.params.allowedValues.join(', ')})`
        : '';
  return `${jsonPath(error.instancePath)}: ${error.message ?? 'is invalid'}${extra}`;
}

/**
 * Loads every request schema (`<Action>.json` in 1.6 and for 2.1's unconfirmed
 * NotifyPeriodicEventStream, `<Action>Request.json` in 2.x) and response
 * schema (`<Action>Response.json`) in `dirs`, each
 * with a validator for the draft its `$schema` names. The dirs must belong to
 * one OCPP version; the default is 1.6 (OCA_SCHEMA_DIRS has them all).
 */
export function loadOcaSchemas(
  dirs: readonly string[] = [OCA_SCHEMAS_DIR, OCA_SECURITY_SCHEMAS_DIR],
): OcaSchemas {
  // multipleOf 0.1 (OCA's limits) in floating point: 0.3 / 0.1 is not a whole number, so a
  // strict check refuses 0.3. Nine decimal digits of tolerance accept what JSON meant.
  const options = { allErrors: true, strict: false, multipleOfPrecision: 9 } as const;
  const draft04 = new AjvDraft04(options);
  addFormats(draft04);
  const draft06 = new Ajv(options);
  draft06.addMetaSchema(
    createRequire(import.meta.url)('ajv/dist/refs/json-schema-draft-06.json') as object,
  );
  addFormats(draft06);
  const validators = new Map<string, ValidateFunction>();
  for (const dir of dirs) {
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.json'))) {
      const schema = JSON.parse(readFileSync(join(dir, file), 'utf8')) as { $schema?: string };
      const name = file.slice(0, -'.json'.length);
      const key = name.endsWith('Response')
        ? `${name.slice(0, -'Response'.length)} response`
        : `${name.endsWith('Request') ? name.slice(0, -'Request'.length) : name} request`;
      validators.set(key, (schema.$schema === DRAFT_06 ? draft06 : draft04).compile(schema));
    }
  }
  const actions = [
    ...new Set([...validators.keys()].map((key) => key.split(' ')[0] ?? key)),
  ].sort();

  return {
    actions,
    check(action, kind, payload) {
      const validator = validators.get(`${action} ${kind}`);
      if (validator === undefined) return undefined;
      if (validator(payload)) return [];
      return (validator.errors ?? []).map(describe);
    },
  };
}
