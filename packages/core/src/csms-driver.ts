/**
 * CSMS drivers for the pre-certification pack (T156): how a scenario's
 * `csmsAction` steps make a particular CSMS send a CALL. A driver maps each
 * CSMS action (RequestStartTransaction, Reset, ...) to HTTP requests on that
 * CSMS's API, written like the scenario `http` step. Templates in them take
 * the scenario's variables plus `station`, `action`, `ocpp` and `payload`,
 * and dotted paths into those (`{{payload.evseId}}`).
 *
 * ```yaml
 * driver: CitrineOS
 * vars: { api: http://localhost:8080 }
 * login:
 *   - { method: POST, url: '{{api}}/dev/token', json: { tenantId: 1 }, save: { token: $.json.accessToken } }
 * headers: { authorization: 'Bearer {{token}}' }
 * actions:
 *   Reset: { method: POST, url: '{{api}}/ocpp/{{ocpp}}/configuration/reset?identifier={{station}}', json: '{{payload}}' }
 *   '*': ...   # any other action
 * ```
 */
import { parseHttpRequest, type HttpRequest } from './scenario.js';
import type { ValidationIssue } from './schema.js';

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export interface CsmsDriver {
  /** Shown in reports: the CSMS this driver is for. */
  name: string;
  /** Defaults for template variables; a precert configuration's `vars` override them. */
  vars: Record<string, string | number | boolean>;
  /** Requests sent once before a scenario's first action, such as a log-in; their `save` values become variables. */
  login: HttpRequest[];
  /** Headers added to every action request. */
  headers: Record<string, string>;
  /** Per CSMS action, the requests that make the CSMS send it; `*` for any other action. */
  actions: Record<string, HttpRequest[]>;
}

export type DriverResult = { ok: true; driver: CsmsDriver } | { ok: false; problems: string[] };

const KEYS = new Set(['driver', 'vars', 'login', 'headers', 'actions', 'description']);

/** Checks a parsed driver document. */
export function parseCsmsDriver(document: unknown, label = 'driver'): DriverResult {
  const problems: string[] = [];
  const issue = (path: string, message: string) => problems.push(`${label}: ${path}: ${message}`);
  if (!isObject(document)) return { ok: false, problems: [`${label}: a driver must be a map`] };
  for (const key of Object.keys(document)) {
    if (!KEYS.has(key)) issue(`$.${key}`, `unknown key (known: ${[...KEYS].join(', ')})`);
  }
  const name = document.driver;
  if (typeof name !== 'string' || name === '') issue('$.driver', 'needs the CSMS name');
  const vars: CsmsDriver['vars'] = {};
  if (document.vars !== undefined) {
    if (!isObject(document.vars)) issue('$.vars', 'must be a map');
    else
      for (const [key, value] of Object.entries(document.vars)) {
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
          vars[key] = value;
        } else issue(`$.vars.${key}`, 'must be a string, number or boolean');
      }
  }
  const headers: Record<string, string> = {};
  if (document.headers !== undefined) {
    if (!isObject(document.headers)) issue('$.headers', 'must be a map');
    else
      for (const [key, value] of Object.entries(document.headers)) {
        if (typeof value === 'string') headers[key] = value;
        else issue(`$.headers.${key}`, 'must be a string');
      }
  }
  const requests = (raw: unknown, path: string): HttpRequest[] => {
    const list = Array.isArray(raw) ? raw : [raw];
    if (list.length === 0) issue(path, 'needs at least one request');
    return list.flatMap((item, index) => {
      const at = Array.isArray(raw) ? `${path}[${index}]` : path;
      const issues: ValidationIssue[] = [];
      const request = parseHttpRequest(item, at, issues);
      for (const i of issues) problems.push(`${label}: ${i.path}: ${i.message}`);
      return request === undefined ? [] : [request];
    });
  };
  const login = document.login === undefined ? [] : requests(document.login, '$.login');
  const actions: CsmsDriver['actions'] = {};
  if (!isObject(document.actions) || Object.keys(document.actions).length === 0) {
    issue('$.actions', 'needs a map of CSMS actions to requests');
  } else {
    for (const [action, raw] of Object.entries(document.actions)) {
      actions[action] = requests(raw, `$.actions.${action}`);
    }
  }
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, driver: { name: name as string, vars, login, headers, actions } };
}

/** The requests that make the CSMS send `action`, or undefined when the driver cannot. */
export function driverRequests(driver: CsmsDriver, action: string): HttpRequest[] | undefined {
  return driver.actions[action] ?? driver.actions['*'];
}
