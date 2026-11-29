import { describe, expect, it } from 'vitest';
import type { LogLine } from './log-format.js';
import { createMasker } from './mask.js';

/** A stand-in keyed hash: the same input always gives the same hex. */
function fakeHash(salt: string) {
  return (text: string) => {
    let h = 0x811c9dc5;
    for (const char of `${salt}|${text}`) h = Math.imul(h ^ char.charCodeAt(0), 0x01000193) >>> 0;
    return (h.toString(16).padStart(8, '0') + 'abcdef0123456789').repeat(2);
  };
}

const line = (
  direction: LogLine['direction'],
  frame: unknown[],
  station = 'SITE-7-CP1',
): LogLine => ({
  at: '2026-11-15T09:00:00.000Z',
  station,
  direction,
  frame,
});

describe('masking', () => {
  it('gives identifiers stable pseudonyms that fit their fields', () => {
    const masker = createMasker(fakeHash('salt'));
    const start = masker.line(
      line('cp-to-csms', [
        2,
        '1',
        'StartTransaction',
        { connectorId: 1, idTag: 'CARD-12345', meterStart: 0 },
      ]),
    );
    const again = masker.line(line('cp-to-csms', [2, '2', 'Authorize', { idTag: 'CARD-12345' }]));
    const pseudonym = (start.frame?.[3] as { idTag: string }).idTag;
    expect(pseudonym).toMatch(/^T[A-Z2-7]{10}$/);
    expect((again.frame?.[3] as { idTag: string }).idTag).toBe(pseudonym);
    expect(start.station).toMatch(/^CP-[A-Z2-7]{10}$/);
    expect(start.station).toBe(masker.station('SITE-7-CP1'));
    const other = createMasker(fakeHash('pepper')).line(
      line('cp-to-csms', [2, '1', 'Authorize', { idTag: 'CARD-12345' }]),
    );
    expect((other.frame?.[3] as { idTag: string }).idTag).not.toBe(pseudonym);
  });

  it('masks serial numbers and SIM ids, and keeps info and vendor error codes', () => {
    const masker = createMasker(fakeHash('salt'));
    const boot = masker.line(
      line('cp-to-csms', [
        2,
        '1',
        'BootNotification',
        {
          chargePointVendor: 'V',
          chargePointModel: 'M',
          chargePointSerialNumber: 'SN-0001',
          meterSerialNumber: 'MTR-9',
          iccid: '8964000000000000001',
          imsi: '530010000000001',
        },
      ]),
    );
    expect(boot.frame?.[3]).toEqual({
      chargePointVendor: 'V',
      chargePointModel: 'M',
      chargePointSerialNumber: expect.stringMatching(/^S[A-Z2-7]{10}$/),
      meterSerialNumber: expect.stringMatching(/^S[A-Z2-7]{10}$/),
      iccid: expect.stringMatching(/^SIM[A-Z2-7]{10}$/),
      imsi: expect.stringMatching(/^SIM[A-Z2-7]{10}$/),
    });
    const status = masker.line(
      line('cp-to-csms', [
        2,
        '2',
        'StatusNotification',
        {
          connectorId: 1,
          status: 'Faulted',
          errorCode: 'GroundFailure',
          info: 'GND',
          vendorErrorCode: 'E101',
        },
      ]),
    );
    expect(status.frame?.[3]).toMatchObject({ info: 'GND', vendorErrorCode: 'E101' });
  });

  it('removes secrets and opaque data, also in answers matched to their CALL', () => {
    const masker = createMasker(fakeHash('salt'));
    const masked = [
      masker.line(line('cp-to-csms', [2, 'd1', 'DataTransfer', { vendorId: 'X', data: 'secret' }])),
      masker.line(line('csms-to-cp', [3, 'd1', { status: 'Accepted', data: 'reply' }])),
      masker.line(
        line('csms-to-cp', [
          2,
          'c1',
          'ChangeConfiguration',
          { key: 'AuthorizationKey', value: '0123456789abcdef' },
        ]),
      ),
      masker.line(
        line('csms-to-cp', [
          2,
          'f1',
          'UpdateFirmware',
          { location: 'ftp://user:pw@files.example.com/fw.bin', retrieveDate: 'x' },
        ]),
      ),
      masker.line(
        line('csms-to-cp', [
          2,
          'i1',
          'InstallCertificate',
          { certificateType: 'X', certificate: 'PEM' },
        ]),
      ),
      masker.line(line('cp-to-csms', [2, 's1', 'SignCertificate', { csr: 'CSR' }])),
    ].map((l) => l.frame?.[l.frame[0] === 3 ? 2 : 3]);
    expect(masked).toEqual([
      { vendorId: 'X', data: '<removed>' },
      { status: 'Accepted', data: '<removed>' },
      { key: 'AuthorizationKey', value: '***' },
      { location: 'ftp://user:***@files.example.com/fw.bin', retrieveDate: 'x' },
      { certificateType: 'X', certificate: '<removed>' },
      { csr: '<removed>' },
    ]);
  });

  it('masks 2.x tokens like idTags, and 2.x passwords', () => {
    const masker = createMasker(fakeHash('salt'));
    const card = masker.line(line('cp-to-csms', [2, 'a1', 'Authorize', { idTag: 'CARD-1' }]));
    const idTag = (card.frame?.[3] as { idTag: string }).idTag;
    const payload = (frame: LogLine) => frame.frame?.[frame.frame[0] === 3 ? 2 : 3];

    const authorize = masker.line(
      line('cp-to-csms', [
        2,
        'a2',
        'Authorize',
        {
          idToken: {
            idToken: 'CARD-1',
            type: 'ISO14443',
            additionalInfo: [{ additionalIdToken: 'NL-ABC-123456789', type: 'eMAID' }],
          },
        },
      ]),
    );
    const answer = masker.line(
      line('csms-to-cp', [
        3,
        'a2',
        {
          idTokenInfo: {
            status: 'Accepted',
            groupIdToken: { idToken: 'GROUP-9', type: 'Central' },
          },
        },
      ]),
    );
    const free = masker.line(
      line('cp-to-csms', [
        2,
        't1',
        'TransactionEvent',
        { eventType: 'Started', idToken: { idToken: '', type: 'NoAuthorization' } },
      ]),
    );
    const variables = masker.line(
      line('csms-to-cp', [
        2,
        'v1',
        'SetVariables',
        {
          setVariableData: [
            {
              attributeValue: 'p4ssw0rd-p4ssw0rd',
              component: { name: 'SecurityCtrlr' },
              variable: { name: 'BasicAuthPassword' },
            },
            {
              attributeValue: '60',
              component: { name: 'OCPPCommCtrlr' },
              variable: { name: 'HeartbeatInterval' },
            },
          ],
        },
      ]),
    );
    const profile = masker.line(
      line('csms-to-cp', [
        2,
        'n1',
        'SetNetworkProfile',
        {
          configurationSlot: 1,
          connectionData: {
            ocppCsmsUrl: 'wss://csms.example.com/ocpp',
            basicAuthPassword: 'slot-secret',
            vpn: {
              server: 'vpn.example.com',
              user: 'cp',
              password: 'vpn-pw',
              key: 'psk',
              type: 'IPSec',
            },
            apn: { apn: 'internet', apnPassword: 'apn-pw', simPin: 1234 },
          },
        },
      ]),
    );

    const token = (payload(authorize) as { idToken: Record<string, unknown> }).idToken;
    // The same card gets the same pseudonym on 1.6 and 2.x.
    expect(token.idToken).toBe(idTag);
    expect(token.type).toBe('ISO14443');
    const extra = (token.additionalInfo as { additionalIdToken: string; type: string }[])[0];
    expect(extra?.additionalIdToken).toMatch(/^T[A-Z2-7]{10}$/);
    expect(extra?.type).toBe('eMAID');
    const group = (payload(answer) as { idTokenInfo: { groupIdToken: { idToken: string } } })
      .idTokenInfo.groupIdToken;
    expect(group.idToken).toMatch(/^T[A-Z2-7]{10}$/);
    expect((payload(free) as { idToken: unknown }).idToken).toEqual({
      idToken: '',
      type: 'NoAuthorization',
    });
    const data = (payload(variables) as { setVariableData: { attributeValue: string }[] })
      .setVariableData;
    expect(data.map((d) => d.attributeValue)).toEqual(['***', '60']);
    expect((payload(profile) as { connectionData: unknown }).connectionData).toEqual({
      ocppCsmsUrl: 'wss://csms.example.com/ocpp',
      basicAuthPassword: '***',
      vpn: { server: 'vpn.example.com', user: 'cp', password: '***', key: '***', type: 'IPSec' },
      // A SIM PIN is a number in the schema: it becomes 0, keeping its type.
      apn: { apn: 'internet', apnPassword: '***', simPin: 0 },
    });
  });

  it('masks more paths and keeps listed ones, and drops text that is not a message', () => {
    const masker = createMasker(fakeHash('salt'), {
      paths: ['DataTransfer.vendorId', '*.messageId'],
      keep: ['Authorize.idTag'],
    });
    const data = masker.line(
      line('cp-to-csms', [2, '1', 'DataTransfer', { vendorId: 'ACME', messageId: 'm' }]),
    );
    expect(data.frame?.[3]).toEqual({
      vendorId: expect.stringMatching(/^X[A-Z2-7]{10}$/),
      messageId: expect.stringMatching(/^X[A-Z2-7]{10}$/),
    });
    const kept = masker.line(line('cp-to-csms', [2, '2', 'Authorize', { idTag: 'CARD-1' }]));
    expect(kept.frame?.[3]).toEqual({ idTag: 'CARD-1' });
    const list = masker.line(
      line('csms-to-cp', [
        2,
        '3',
        'SendLocalList',
        {
          listVersion: 1,
          updateType: 'Full',
          localAuthorizationList: [
            { idTag: 'CARD-2', idTagInfo: { status: 'Accepted', parentIdTag: 'P-1' } },
          ],
        },
      ]),
    );
    const entry = (
      list.frame?.[3] as {
        localAuthorizationList: { idTag: string; idTagInfo: { parentIdTag: string } }[];
      }
    ).localAuthorizationList[0]!;
    expect(entry.idTag).toMatch(/^T/);
    expect(entry.idTagInfo.parentIdTag).toMatch(/^T/);
    const text: LogLine = {
      at: '2026-11-15T09:00:00.000Z',
      station: 'SITE-7-CP1',
      direction: 'cp-to-csms',
      text: 'CARD-1 broke',
    };
    expect(masker.line(text).text).toBe('<removed>');
  });
});
