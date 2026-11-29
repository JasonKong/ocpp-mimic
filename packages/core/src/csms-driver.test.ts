import { describe, expect, it } from 'vitest';
import { driverRequests, parseCsmsDriver } from './csms-driver.js';

describe('CSMS drivers', () => {
  it('reads a driver: vars, login, headers and requests per action', () => {
    const result = parseCsmsDriver({
      driver: 'Example CSMS',
      vars: { api: 'http://localhost:8080', tenant: 1 },
      login: [{ method: 'POST', url: '{{api}}/login', save: { token: '$.json.token' } }],
      headers: { authorization: 'Bearer {{token}}' },
      actions: {
        Reset: { method: 'POST', url: '{{api}}/reset/{{station}}', json: '{{payload}}' },
        '*': [{ url: '{{api}}/any/{{action}}', expect: { status: [200, 502] } }],
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.driver).toMatchObject({
      name: 'Example CSMS',
      vars: { api: 'http://localhost:8080', tenant: 1 },
      headers: { authorization: 'Bearer {{token}}' },
    });
    expect(result.driver.login).toHaveLength(1);
    expect(driverRequests(result.driver, 'Reset')?.[0]).toMatchObject({
      kind: 'http',
      method: 'POST',
      url: '{{api}}/reset/{{station}}',
    });
    // Any other action takes `*`.
    expect(driverRequests(result.driver, 'ClearCache')?.[0]).toMatchObject({
      method: 'GET',
      expect: { status: [200, 502] },
    });
  });

  it('says what is wrong', () => {
    const result = parseCsmsDriver(
      { vars: { bad: [1] }, actions: { Reset: { method: 'BREW' } }, extra: true },
      'mine.yaml',
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining('mine.yaml: $.extra: unknown key'),
        expect.stringContaining('$.driver: needs the CSMS name'),
        expect.stringContaining('$.vars.bad'),
        expect.stringContaining('$.actions.Reset'),
      ]),
    );
    expect(parseCsmsDriver({ driver: 'x' }).ok).toBe(false);
    const none = { driver: 'x', actions: { Reset: { url: 'http://h' } } };
    const ok = parseCsmsDriver(none);
    expect(ok.ok && driverRequests(ok.driver, 'ClearCache')).toBe(undefined);
  });
});
