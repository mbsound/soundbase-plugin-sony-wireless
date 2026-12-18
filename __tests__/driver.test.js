// The protocol layer: frames, status parsing, channel plans, the client and discovery.

import test from 'node:test';
import assert from 'node:assert/strict';
import { encode, decode, checksum, FrameReader, KIND, OP, encodeText, decodeText } from '../driver/dwx/frame.js';
import { parseStatus, rssiToDbm, afToDb, batteryPercent, rxAlerts, qlPercent, V4_SIZES } from '../driver/dwx/status.js';
import { planFor, frequencyOf, nearestChannel, bandRange } from '../driver/dwx/channel-plan.js';
import { DwxClient } from '../driver/dwx/client.js';
import { DwrReceiver, rfPowerSteps } from '../driver/dwx/receiver.js';
import { findUnits, broadcastAddresses } from '../driver/dwx/discovery.js';
import { FakeDwr } from '../driver/fake/fake-dwr.js';

test('a find request is ten bytes with a checksum that zeroes the sum', () => {
  const f = encode({ cls: 1, kind: KIND.write, op: OP.find, payload: [0xff] });
  assert.deepEqual([...f], [0x01, 0x00, 0x00, 0x01, 0x0a, 0x00, 0x01, 0xff, 0xfe, 0xf4]);
  const sum = [...f.subarray(0, 8)].reduce((a, b) => a + b, 0) + f.readUInt16BE(8);
  assert.equal(sum & 0xffff, 0);
});

test('a read carries a single 0xFF and round-trips', () => {
  const f = encode({ cls: 1, seq: 7, channel: 2, kind: KIND.read, op: OP.status });
  const d = decode(f);
  assert.deepEqual({ cls: d.cls, seq: d.seq, channel: d.channel, kind: d.kind, op: d.op }, { cls: 1, seq: 7, channel: 2, kind: 0, op: 0x10 });
  assert.deepEqual([...d.payload], [0xff]);
});

test('a bad checksum or length is refused', () => {
  const f = encode({ op: OP.model });
  f[f.length - 1] ^= 1;
  assert.throws(() => decode(f), /checksum/);
  assert.throws(() => decode(f.subarray(0, 8)), /shorter/);
  assert.equal(checksum(Buffer.from([1, 2, 3])), 0x10000 - 6);
});

test('the stream reader splits frames however the bytes arrive', () => {
  const a = encode({ op: 1, payload: [1, 2, 3] });
  const b = encode({ op: 2, payload: Buffer.alloc(300) });
  const r = new FrameReader();
  const all = Buffer.concat([a, b]);
  const out = [...r.push(all.subarray(0, 5)), ...r.push(all.subarray(5, 20)), ...r.push(all.subarray(20))];
  assert.deepEqual(out.map((x) => decode(x).op), [1, 2]);
});

test('text fields pad with spaces and trim on read', () => {
  assert.equal(encodeText('VOX', 16).toString('latin1'), 'VOX             ');
  assert.equal(encodeText('A NAME THAT IS TOO LONG', 16).length, 16);
  assert.equal(decodeText(Buffer.from('LEAD   \0\0')), 'LEAD');
});

test('meter and battery conversions', () => {
  assert.equal(rssiToDbm(30), -83);
  assert.equal(rssiToDbm(5), -108);
  assert.equal(afToDb(20), -20);
  assert.equal(afToDb(0), 0);
  assert.equal(batteryPercent(0), 100);
  assert.equal(batteryPercent(4), 80);
  assert.equal(batteryPercent(20), 0);
  assert.equal(batteryPercent(0x1f), null);
  assert.deepEqual([4000, 4540, 4939, 4940, 5038, 5039, 5040, 6000].map(qlPercent), [0, 21, 43, 43, 71, 86, 100, 100]);
  assert.deepEqual(rxAlerts(0x25), { afPeak: true, batteryLow: false, rfLow: true, qlLow: false, encryptionMismatch: false, rfOver: true, codecMismatch: false });
});

test('a V4 status from the fake parses into common, rx, rm and meta', () => {
  const fake = new FakeDwr();
  const s = parseStatus(fake.statusPayload());
  assert.equal(s.version, 4);
  assert.deepEqual(s.missing, []);
  assert.equal(s.common.receiverName, 'DWR SIM');
  const c = s.channels[1];
  assert.equal(c.rx.label, 'CH2');
  assert.equal(c.rx.bandCode, 25);
  assert.equal(c.rx.channel, 52);
  assert.equal(c.meta.transmitter, 'DWT-B30');
  assert.equal(c.meta.rfPowerMode, 'Mid');
  assert.equal(c.meta.rfPowerMw, 10);
  assert.equal(c.rm.txName, 'TX 2');
});

test('older status formats are read in full, minus the fields they never carried', () => {
  for (const format of [3, 2]) {
    const fake = new FakeDwr({ format });
    fake.channels[1].rssi = [61, 44, 0, 0];
    const s = parseStatus(fake.statusPayload());
    assert.equal(s.version, format);
    assert.ok(s.missing.includes('channel label'));
    const rx = s.channels[1].rx;
    assert.deepEqual(rx.rssi.slice(0, 2), [61, 44], `V${format} RSSI`);
    assert.equal(rx.afLevel, 20, `V${format} AF`);
    assert.equal(rx.bandCode, 25);
    assert.equal(rx.group, 0);
    assert.equal(rx.channel, 52, `V${format} channel`);
    assert.equal(rx.codecMode, 'Mode 1 – Backwards Compatibility');
    assert.equal(rx.encryption, 'Off');
    assert.equal(rx.outputLevel, 'Line');
    assert.equal(rx.label, '');
    assert.equal(s.common.receiverName, 'DWR SIM');
    assert.equal(s.common.wordSync, 'Auto');
    assert.equal(s.channels[1].meta.transmitter, 'DWT-B30');
  }
  const v2 = parseStatus(new FakeDwr({ format: 2 }).statusPayload());
  assert.equal(v2.channels[0].rx.mainOutLevel, 0xff);
  assert.equal(v2.common.ipAddress, null);
  assert.equal(v2.common.diversity, null);
  assert.throws(() => parseStatus(Buffer.alloc(164)), /not a format/);
  assert.equal(V4_SIZES.common + 2 * (V4_SIZES.rx + V4_SIZES.rm + V4_SIZES.meta) + 4, 406);
});

test('channel plans turn band, group and channel into MHz and back', () => {
  const plan = planFor(7, 145); // DWR-R03D, North America wideband
  assert.equal(plan.region, 'north-america');
  assert.equal(frequencyOf(plan, 25, 0, 0), 470.125);
  assert.equal(frequencyOf(plan, 25, 0, 40), 475.125);
  assert.deepEqual(bandRange(plan, 25), { min: 470.125, max: 493.875 });
  assert.deepEqual(nearestChannel(plan, 25, 480.3), { group: 0, channel: 80, mhz: 480.25 });
  assert.equal(planFor(7, 99), null);
  assert.equal(planFor(2, 145), null);
});

test('RF power steps come from the transmitter table holding the current setting', () => {
  assert.deepEqual(rfPowerSteps('DWT-B30', 0x200a).map((s) => s.value), [0x1002, 0x200a, 0x4019]);
  assert.deepEqual(rfPowerSteps('DWT-B01', 0x4032).map((s) => s.label), ['Low (1 mW)', 'Mid (10 mW)', 'High (50 mW)']);
});

test('discovery finds the fake on its port', async () => {
  const fake = await new FakeDwr().start();
  try {
    const found = await findUnits({ port: fake.udpPort, targets: ['127.0.0.1'], waitMs: 300 });
    assert.deepEqual(found, [{ host: '127.0.0.1', cls: 1 }]);
    assert.ok(broadcastAddresses({ en0: [{ family: 'IPv4', address: '192.0.2.10', netmask: '255.255.255.0', internal: false }] }).includes('192.0.2.255'));
  } finally {
    await fake.stop();
  }
});

test('the client handshakes on UDP, then reads and writes on TCP', async () => {
  const fake = await new FakeDwr().start();
  const c = new DwxClient({ host: '127.0.0.1', udpPort: fake.udpPort, tcpPort: fake.tcpPort });
  try {
    await c.connect();
    assert.equal(fake.connected, true);
    assert.deepEqual([...(await c.read(OP.model))], [7]);
    await c.write(OP.codecMode, [2], 1);
    assert.equal(fake.channels[0].codecMode, 2);
    fake.refuse.add(OP.wordSync);
    await assert.rejects(c.write(OP.wordSync, [1]), (err) => err.refused === true);
  } finally {
    c.close();
    await fake.stop();
  }
});

test('a handshake nobody answers fails instead of hanging', async () => {
  const fake = await new FakeDwr().start();
  fake.silent = true;
  const c = new DwxClient({ host: '127.0.0.1', udpPort: fake.udpPort, tcpPort: fake.tcpPort, timeoutMs: 150, handshakeTries: 2, handshakeRetryMs: 10 });
  try {
    await assert.rejects(c.connect(), /did not answer/);
  } finally {
    c.close();
    await fake.stop();
  }
});

test('the receiver identifies, polls, writes and reports a lost session', async () => {
  const fake = await new FakeDwr({ modelCode: 4, destination: 30 }).start();
  const r = new DwrReceiver({ host: '127.0.0.1', pollMs: 30, client: { udpPort: fake.udpPort, tcpPort: fake.tcpPort } });
  try {
    const id = await r.open();
    assert.deepEqual(id, { modelCode: 4, model: 'DWR-R02DN', modelId: 'dwr-r02dn', destination: 30, firmware: '2.10' });
    assert.equal(r.plan.destination, 'W');
    let s = await r.setGroupChannel(2, { band: 26, group: 0, number: 3 });
    assert.equal(frequencyOf(r.plan, s.channels[1].rx.bandCode, 0, s.channels[1].rx.channel), 494.5);
    s = await r.setTxName(1, 'LEAD VOX');
    assert.equal(s.channels[0].meta.txName, 'LEAD VOX');
    const lost = new Promise((resolve) => r.once('lost', resolve));
    fake.dropSessions();
    await lost;
    assert.equal(r.closed, true);
  } finally {
    r.close();
    await fake.stop();
  }
});
