import { describe, expect, it } from 'vitest';
import { isJsonPath, matchValue, operatorProblems, readPath } from './match.js';
import { maskSecrets, renderTemplates, TemplateError, templateRefs } from './template.js';

const context = {
  vars: { TAG: 'TAG-001', tx: 101, on: true, obj: { a: 1 } },
  env: { TOKEN: 's3cret', EMPTY: '' },
};

describe('templates', () => {
  it('replaces variables in strings at any depth', () => {
    const { value, secrets } = renderTemplates(
      { idTag: '{{TAG}}', nested: [{ text: 'card {{ TAG }} on' }], n: 5 },
      context,
    );
    expect(value).toEqual({ idTag: 'TAG-001', nested: [{ text: 'card TAG-001 on' }], n: 5 });
    expect(secrets).toEqual([]);
  });

  it('trims the spaces inside a template, quickly even when it never closes', () => {
    expect(renderTemplates({ a: '{{   TAG\t}}', b: '{{ tx }}' }, context).value).toEqual({
      a: 'TAG-001',
      b: 101,
    });
    const open = `{{{{${' '.repeat(100_000)}`;
    const started = performance.now();
    expect(renderTemplates({ open }, context).value).toEqual({ open });
    expect(templateRefs({ open }).refs).toEqual([]);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('keeps the type of a value that is exactly one template', () => {
    expect(
      renderTemplates({ a: '{{tx}}', b: '{{on}}', c: 'tx={{tx}}', d: '{{obj}}' }, context).value,
    ).toEqual({ a: 101, b: true, c: 'tx=101', d: { a: 1 } });
  });

  it('reads environment variables and reports them as secrets', () => {
    const rendered = renderTemplates('Bearer {{env.TOKEN}}', context);
    expect(rendered).toEqual({ value: 'Bearer s3cret', secrets: ['s3cret'] });
    expect(maskSecrets('auth: Bearer s3cret!', rendered.secrets)).toBe('auth: Bearer ***!');
    expect(renderTemplates('{{env.EMPTY}}', context).secrets).toEqual([]);
  });

  it('fails clearly for unknown names', () => {
    expect(() => renderTemplates('{{NOPE}}', context)).toThrow(
      new TemplateError('unknown variable NOPE'),
    );
    expect(() => renderTemplates('{{env.MISSING}}', context)).toThrow(
      'environment variable MISSING is not set',
    );
  });

  it('gives the current time, shifted by a duration, for now', () => {
    const at = { ...context, now: () => Date.parse('2026-11-14T10:00:00Z') };
    expect(
      renderTemplates(
        { a: '{{now}}', b: '{{now+90s}}', c: '{{ now - 1h }}', d: 'until {{now+1m}}' },
        at,
      ).value,
    ).toEqual({
      a: '2026-11-14T10:00:00.000Z',
      b: '2026-11-14T10:01:30.000Z',
      c: '2026-11-14T09:00:00.000Z',
      d: 'until 2026-11-14T10:01:00.000Z',
    });
    expect(templateRefs('{{now+5s}} {{now+soon}}')).toEqual({
      refs: [{ name: 'now', env: false, offsetMs: 5000 }],
      invalid: ['{{now+soon}}'],
    });
  });

  it('lists references and malformed templates', () => {
    expect(templateRefs({ a: '{{A}} {{env.B}}', b: ['{{env}}', '{{1x}}', '{{ C }}'] })).toEqual({
      refs: [
        { name: 'A', env: false },
        { name: 'B', env: true },
        { name: 'C', env: false },
      ],
      invalid: ['{{env}}', '{{1x}}'],
    });
  });
});

describe('matching', () => {
  it('matches the given fields only, arrays element by element', () => {
    const actual = { status: 'Charging', errorCode: 'NoError', list: [{ a: 1, b: 2 }] };
    expect(matchValue({ status: 'Charging' }, actual)).toEqual([]);
    expect(matchValue({ list: [{ a: 1 }] }, actual)).toEqual([]);
    expect(matchValue({ status: 'Available', missing: 1 }, actual)).toEqual([
      { path: '$.status', message: 'expected "Available", found "Charging"' },
      { path: '$.missing', message: 'expected 1, found nothing' },
    ]);
    expect(matchValue({ list: [] }, actual)).toEqual([
      { path: '$.list', message: 'expected 0 items, found 1' },
    ]);
    expect(matchValue({ list: { a: 1 } }, actual)).toEqual([
      { path: '$.list', message: 'expected an object, found [{"a":1,"b":2}]' },
    ]);
  });

  it('supports the operators', () => {
    const actual = { id: 'TAG-7', n: 5, s: '125', x: null };
    expect(
      matchValue({ id: { $regex: '^TAG-' }, n: { $gt: 4 }, s: { $gte: 125 } }, actual),
    ).toEqual([]);
    expect(matchValue({ n: { $lt: 5 } }, actual)).toEqual([
      { path: '$.n', message: 'expected a number below 5, found 5' },
    ]);
    expect(matchValue({ id: { $exists: true }, none: { $exists: false } }, actual)).toEqual([]);
    expect(matchValue({ none: { $exists: true } }, actual)).toEqual([
      { path: '$.none', message: 'expected a value, found nothing' },
    ]);
    expect(matchValue({ n: { $ne: 5 } }, actual)).toEqual([
      { path: '$.n', message: 'expected anything but 5' },
    ]);
    expect(matchValue({ x: null }, actual)).toEqual([]);
  });

  it('supports $contains and $size on arrays, and several operators on one field', () => {
    const actual = {
      keys: [
        { key: 'A', value: '1' },
        { key: 'B', value: '2' },
      ],
      n: 5,
    };
    expect(matchValue({ keys: { $contains: { key: 'B' } } }, actual)).toEqual([]);
    expect(matchValue({ keys: { $size: 2 } }, actual)).toEqual([]);
    expect(
      matchValue({ keys: { $size: { $gte: 1, $lt: 3 }, $contains: { key: 'A' } } }, actual),
    ).toEqual([]);
    expect(matchValue({ n: { $gt: 1, $lt: 9 } }, actual)).toEqual([]);
    expect(matchValue({ keys: { $contains: { key: 'C' } } }, actual)).toEqual([
      { path: '$.keys', message: 'expected an item matching {"key":"C"} among 2 items' },
    ]);
    expect(matchValue({ keys: { $size: { $gte: 3 } } }, actual)).toEqual([
      { path: '$.keys.length', message: 'expected a number at least 3, found 2' },
    ]);
    expect(matchValue({ n: { $size: 1 } }, actual)).toEqual([
      { path: '$.n', message: 'expected an array, found 5' },
    ]);
  });

  it('checks operators before they are used', () => {
    expect(operatorProblems({ a: { $gt: 1 }, b: [{ $regex: 'x' }] })).toEqual([]);
    expect(operatorProblems({ a: { $size: 'x' }, b: { $contains: { c: { $gt: 'y' } } } })).toEqual([
      { path: '$.a', message: '$size takes a whole number or comparisons such as { $gte: 1 }' },
      { path: '$.b.$contains.c', message: '$gt takes a number (or a template for one)' },
    ]);
    expect(operatorProblems({ a: { $near: 1 }, b: { $gt: '1' }, c: { $regex: '(' } })).toEqual([
      {
        path: '$.a',
        message:
          'unknown operator $near (use $exists, $regex, $ne, $gt, $gte, $lt, $lte, $contains, $size)',
      },
      { path: '$.b', message: '$gt takes a number (or a template for one)' },
      { path: '$.c', message: '$regex is not a valid regular expression' },
    ]);
  });

  it('reads JSON paths', () => {
    const root = { answer: { transactionId: 7, list: [{ id: 'a' }] } };
    expect(readPath(root, '$.answer.transactionId')).toBe(7);
    expect(readPath(root, '$.answer.list[0].id')).toBe('a');
    expect(readPath(root, '$.answer.nope')).toBeUndefined();
    expect(readPath(root, '$')).toBe(root);
    expect(isJsonPath('$.a[0].b')).toBe(true);
    expect(isJsonPath('answer.id')).toBe(false);
  });
});

describe('templates with paths (CSMS drivers)', () => {
  const vars = {
    station: 'CP-1',
    payload: { evseId: 2, list: [{ idTag: 'A' }, { idTag: 'B' }], nested: { deep: 'x' } },
  };
  const render = (value: unknown) =>
    renderTemplates(value, { vars, env: { SECRET: 's' }, paths: true }).value;

  it('reads dotted paths, indexes and every item, with their types', () => {
    expect(
      render({
        id: '{{payload.evseId}}',
        first: '{{payload.list[0].idTag}}',
        tags: '{{payload.list[*].idTag}}',
        text: '{{station}}/{{payload.nested.deep}}',
        whole: '{{payload.nested}}',
      }),
    ).toEqual({ id: 2, first: 'A', tags: ['A', 'B'], text: 'CP-1/x', whole: { deep: 'x' } });
  });

  it('leaves out a missing optional value and refuses a missing required one', () => {
    expect(
      render({ connectorId: '{{payload.connectorId?}}', list: ['{{payload.no?}}', 1] }),
    ).toEqual({
      list: [1],
    });
    expect(() => render({ connectorId: '{{payload.connectorId}}' })).toThrow(TemplateError);
    expect(() => render({ x: '{{nothing.here}}' })).toThrow(/unknown variable nothing/);
  });

  it('keeps env and now, and takes no paths unless asked', () => {
    expect(render({ secret: '{{env.SECRET}}' })).toEqual({ secret: 's' });
    expect(() => renderTemplates({ id: '{{payload.evseId}}' }, { vars, env: {} })).toThrow(
      TemplateError,
    );
  });
});
