'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseShadow } = require('../lib/decode');
const { presignIotWebsocketUrl } = require('../lib/sigv4');

test('decodes confirmed readings', () => {
  const st = parseShadow({ state: {
    reported: { devices: {
      deviceSteamStatus: '0001', deviceSteamRemainTime: '0014', deviceSteamTime: '0019',
      deviceRoomTemp: '01B0', deviceSteamTemp: 985, deviceSteamH20: true, deviceHubVersion: '1.2.3',
      deviceProgramList: [{ id: 1, program_name: 'default' }, { id: 7, program_name: '25@45' }],
    } },
    desired: { steam: { appProgram: { id: 7, program_name: '25@45' } } },
  } });
  assert.equal(st.steaming, true);
  assert.equal(st.remainingMinutes, 20);
  assert.equal(st.sessionMinutes, 25);
  assert.equal(st.roomTempC, 24);            // wall unit showed 24
  assert.equal(parseShadow({ state: { reported: { devices: { deviceRoomTemp: '0276' } } } }).roomTempC, 35);
  assert.equal(st.steamHeadTempC, 98.5);
  assert.equal(st.currentProgramName, '25@45');
  assert.equal(parseShadow({ state: { reported: { devices: { deviceSteamStatus: '0000' } } } }).steaming, false);
  assert.equal(parseShadow({}).steaming, false);
});

test('SigV4 presign signature matches the AWS SDK signer', async (t) => {
  let SignatureV4, Sha256;
  try {
    ({ SignatureV4 } = require('@smithy/signature-v4'));
    ({ Sha256 } = require('@aws-crypto/sha256-js'));
  } catch { return t.skip('AWS signer not installed'); }
  const creds = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', sessionToken: 'tok/en+==' };
  const now = new Date('2026-12-15T16:00:00Z');
  const host = 'example-ats.iot.us-east-2.amazonaws.com';
  const mine = new URL(presignIotWebsocketUrl({ host, region: 'us-east-2', ...creds, now, expires: 3600 }));
  const signer = new SignatureV4({ service: 'iotdevicegateway', region: 'us-east-2', sha256: Sha256,
    credentials: { accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey } });
  const req = await signer.presign({ method: 'GET', protocol: 'wss:', hostname: host, path: '/mqtt', headers: { host }, query: {} },
    { signingDate: now, expiresIn: 3600 });
  assert.equal(mine.searchParams.get('X-Amz-Signature'), req.query['X-Amz-Signature']);
  assert.equal(mine.searchParams.get('X-Amz-Credential'), req.query['X-Amz-Credential']);
  // Token is appended after signing (AWS IoT requirement) and must round-trip exactly.
  assert.equal(mine.searchParams.get('X-Amz-Security-Token'), creds.sessionToken);
});
