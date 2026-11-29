/**
 * Scenario templates: `{{NAME}}` is replaced by a variable and `{{env.NAME}}`
 * by an environment variable. A string that is exactly one template takes
 * the variable's value with its type, so `"{{tx}}"` can stand for a number.
 * `{{now}}`, `{{now+30s}}` and `{{now-1h}}` are the current time, shifted by
 * a duration, as an ISO 8601 timestamp.
 */
import { parseDuration } from './persona.js';

/** Names a variable can have; `env` is reserved for environment variables. */
export const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Without `\s*` around a lazy group, which backtracks badly on `{{` and many spaces: the
// inner text is trimmed where it is read.
const TEMPLATE = /\{\{([^{}]*)\}\}/g;
const WHOLE_TEMPLATE = /^\{\{([^{}]*)\}\}$/;

export interface TemplateContext {
  vars: Readonly<Record<string, unknown>>;
  env: Readonly<Record<string, string | undefined>>;
  /** The current time for `{{now}}`; Date.now by default. */
  now?: () => number;
  /**
   * Also take paths into variables (CSMS drivers): `{{payload.evseId}}`,
   * `{{list[0]}}`, `{{list[*].idTag}}` for that field of every item, and a
   * trailing `?` for a value that may be missing (the key is then left out).
   */
  paths?: boolean;
}

const PATH = /^([A-Za-z_][A-Za-z0-9_]*)((?:\.[A-Za-z0-9_]+|\[(?:\d+|\*)\])*)(\?)?$/;
/** Marks a missing optional value; objects drop keys that have it. */
const MISSING = Symbol('missing');

export interface Rendered<T> {
  value: T;
  /** Environment values used, to be masked in output and reports. */
  secrets: string[];
}

export class TemplateError extends Error {}

/** A template reference: a variable, an environment variable (`env`), or the time (`offsetMs`). */
export interface TemplateRef {
  name: string;
  env: boolean;
  /** For `{{now±duration}}`: the shift in ms from the current time. */
  offsetMs?: number;
}

const NOW = /^now(?:\s*([+-])\s*(\S+))?$/;

function parseRef(text: string): TemplateRef | undefined {
  const now = NOW.exec(text);
  if (now !== null) {
    if (now[2] === undefined) return { name: 'now', env: false, offsetMs: 0 };
    const ms = parseDuration(now[2]);
    if (ms === undefined) return undefined;
    return { name: 'now', env: false, offsetMs: now[1] === '-' ? -ms : ms };
  }
  if (text.startsWith('env.')) {
    const name = text.slice('env.'.length);
    return VARIABLE_NAME.test(name) ? { name, env: true } : undefined;
  }
  return VARIABLE_NAME.test(text) && text !== 'env' ? { name: text, env: false } : undefined;
}

/** Every template inside `value` (strings at any depth), or the malformed ones as `invalid`. */
export function templateRefs(value: unknown): { refs: TemplateRef[]; invalid: string[] } {
  const refs: TemplateRef[] = [];
  const invalid: string[] = [];
  const visit = (node: unknown): void => {
    if (typeof node === 'string') {
      for (const match of node.matchAll(TEMPLATE)) {
        const ref = parseRef((match[1] ?? '').trim());
        if (ref === undefined) invalid.push(match[0]);
        else refs.push(ref);
      }
    } else if (Array.isArray(node)) {
      node.forEach(visit);
    } else if (typeof node === 'object' && node !== null) {
      Object.values(node).forEach(visit);
    }
  };
  visit(value);
  return { refs, invalid };
}

/** Replaces every template inside `value`. Throws a TemplateError for unknown names. */
export function renderTemplates<T>(value: T, context: TemplateContext): Rendered<T> {
  const secrets = new Set<string>();
  const lookup = (text: string): unknown => {
    const path = context.paths === true ? PATH.exec(text) : null;
    // `env.NAME` and `now` keep their own meaning.
    if (path !== null && path[1] !== 'env' && (path[2] !== '' || path[3] !== undefined)) {
      const [, name = '', rest = '', optional] = path;
      if (!Object.hasOwn(context.vars, name)) throw new TemplateError(`unknown variable ${name}`);
      const steps = [...rest.matchAll(/\.([A-Za-z0-9_]+)|\[(\d+|\*)\]/g)].map(
        ([, key, index]) => key ?? index ?? '',
      );
      const walk = (value: unknown, at: number): unknown => {
        if (at === steps.length) return value;
        const step = steps[at] ?? '';
        if (step === '*') {
          return Array.isArray(value) ? value.map((item) => walk(item, at + 1)) : undefined;
        }
        const next =
          typeof value === 'object' && value !== null
            ? (value as Record<string, unknown>)[step]
            : undefined;
        return next === undefined ? undefined : walk(next, at + 1);
      };
      const found = walk(context.vars[name], 0);
      if (found === undefined) {
        if (optional !== undefined) return MISSING;
        throw new TemplateError(`{{${text}}} has no value`);
      }
      return found;
    }
    const ref = parseRef(text);
    if (ref === undefined) throw new TemplateError(`invalid template {{${text}}}`);
    if (ref.offsetMs !== undefined && !Object.hasOwn(context.vars, 'now')) {
      return new Date((context.now ?? Date.now)() + ref.offsetMs).toISOString();
    }
    if (ref.env) {
      const found = context.env[ref.name];
      if (found === undefined) {
        throw new TemplateError(`environment variable ${ref.name} is not set`);
      }
      if (found !== '') secrets.add(found);
      return found;
    }
    if (!Object.hasOwn(context.vars, ref.name)) {
      throw new TemplateError(`unknown variable ${ref.name}`);
    }
    return context.vars[ref.name];
  };
  const text = (found: unknown) =>
    typeof found === 'string' ? found : (JSON.stringify(found) ?? String(found));
  const visit = (node: unknown): unknown => {
    if (typeof node === 'string') {
      const whole = WHOLE_TEMPLATE.exec(node);
      if (whole !== null) return lookup((whole[1] ?? '').trim());
      return node.replace(TEMPLATE, (_match, inner: string) => text(lookup(inner.trim())));
    }
    if (Array.isArray(node)) return node.map(visit).filter((child) => child !== MISSING);
    if (typeof node === 'object' && node !== null) {
      return Object.fromEntries(
        Object.entries(node)
          .map(([key, child]) => [key, visit(child)])
          .filter(([, child]) => child !== MISSING),
      );
    }
    return node;
  };
  return { value: visit(value) as T, secrets: [...secrets] };
}

/** `text` with every secret replaced by `***`. */
export function maskSecrets(text: string, secrets: readonly string[]): string {
  return [...secrets]
    .sort((a, b) => b.length - a.length)
    .reduce((masked, secret) => masked.split(secret).join('***'), text);
}
