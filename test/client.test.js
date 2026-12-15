'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { FakeModule } = require('./fake-module');
const { Intouch2Client, layout: L, fToRaw, checkWrite, WriteRefused } = require('../lib/intouch2');

const fast = { helloTimeout: 200, pingGateInterval: 100, filesTimeout: 300, readTimeout: 300, writeConfirm: 300, offInterval: 200, offWindow: 2000, pingInterval: 200, lostAfter: 1500 };
const ceilings = { minutesCeiling: 15, temperatureCeilingRaw: fToRaw(110) };

async function setup(opts) {
  const fake = await new FakeModule(opts).start();
  const client = new Intouch2Client({ host: '127.0.0.1', port: fake.port, timing: fast });
  client.run();
  await client.waitFor(() => client.connected, 5000);
  return { fake, client, done: () => { client.close(); fake.stop(); } };
}

test('connects and decodes the status block', async () => {
  const { client, done } = await setup();
  try {
    const st = client.status();
    assert.equal(client.module.name, 'Test Steamer');
    assert.equal(st.steamOn, false);
    assert.equal(st.firmware, 'MrSteam 90 v11.0');
    assert.equal(st.unitMaxMinutes, 60);
    assert.equal(st.water, true);
    assert.equal(st.roomRaw, null); // placeholders: no reading
  } finally { done(); }
});

test('start writes on, minutes, temperature; stop turns off', async () => {
  const { fake, client, done } = await setup();
  try {
    assert.equal(await client.startSession(12, fToRaw(108), ceilings), true);
    assert.deepEqual(fake.writes.map((w) => [w.address, w.value]), [[L.STEAM, 1], [L.MINUTES, 12], [L.TARGET_TEMPERATURE, 760]]);
    const st = client.status();
    assert.equal(st.steamOn, true);
    assert.equal(st.minutes, 12);
    assert.equal(st.minutesLeft, 12);
    // room reading appears once someone presses a button at the wall
    fake.pressButton(523);
    await client.waitFor(() => client.status().roomRaw === 523, 1000);
    assert.equal(client.status().roomRaw, 523);
    await client.stopSession();
    assert.equal(client.status().steamOn, false);
    assert.equal(client.status().roomRaw, null);
  } finally { done(); }
});

test('reads survive lost chunks', async () => {
  const { client, done } = await setup({ dropFirstChunkEvery: 2 });
  try {
    for (let i = 0; i < 4; i++) await client.readBlock(L.STATUS_START, L.STATUS_LENGTH);
    assert.equal(client.status().firmware, 'MrSteam 90 v11.0');
  } finally { done(); }
});

test('a refused start is reported and off is sent', async () => {
  const { fake, client, done } = await setup();
  fake.refuseStarts = true;
  try {
    await assert.rejects(client.startSession(10, fToRaw(105), ceilings), /did not turn on/);
    assert.ok(fake.writes.some((w) => w.address === L.STEAM && w.value === 0));
  } finally { done(); }
});

test('wall-control off is seen through a push', async () => {
  const { fake, client, done } = await setup();
  try {
    await client.startSession(10, fToRaw(105), ceilings);
    fake.wallOff();
    await client.waitFor(() => !client.status().steamOn, 1000);
    assert.equal(client.status().steamOn, false);
  } finally { done(); }
});

test('allow-list and hard caps', () => {
  const limits = { minutesMax: 60, temperatureMin: 700, temperatureMax: 830 };
  assert.throws(() => checkWrite(L.STEAM, 2, limits), WriteRefused);
  assert.throws(() => checkWrite(L.MINUTES, 61, { ...limits, minutesMax: 99 }), WriteRefused);
  assert.throws(() => checkWrite(L.TARGET_TEMPERATURE, 890, { ...limits, temperatureMax: 900 }), WriteRefused); // above the 120 °F hard cap
  assert.throws(() => checkWrite(L.TARGET_TEMPERATURE, 840, limits), WriteRefused); // above the ceiling in force
  assert.throws(() => checkWrite(0x0107, 1, limits), WriteRefused);
  assert.equal(checkWrite(L.TARGET_TEMPERATURE, 880, { ...limits, temperatureMax: 880 }), 2);
});

test('module going silent marks the client disconnected', async () => {
  const { fake, client, done } = await setup();
  try {
    fake.stop();
    assert.ok(await client.waitFor(() => !client.connected, 3000));
  } finally { client.close(); }
});

test('layout version 2 (MrSteam 90 v8.0) is writable and writes quote version 2', async () => {
  const { fake, client, done } = await setup({ version: 2 });
  try {
    assert.deepEqual(client.versions, { config: 2, status: 2 });
    assert.equal(client.writable, true);
    assert.equal(await client.startSession(10, fToRaw(105), ceilings), true);
    assert.equal(client.status().steamOn, true);
    await client.stopSession();
    assert.equal(client.status().steamOn, false);
  } finally { done(); }
});

test('an unknown layout version stays read-only', async () => {
  const { client, done } = await setup({ version: 4 });
  try {
    assert.equal(client.writable, false);
    await assert.rejects(client.startSession(10, fToRaw(105), ceilings), /read-only/);
  } finally { done(); }
});
