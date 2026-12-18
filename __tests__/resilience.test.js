// The adapter on its own against a simulated receiver that misbehaves.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMonitoringAdapter, SIMULATED } from '../adapter.js';
import { MODELS } from '../driver/dwx/receiver.js';
import { planFor } from '../driver/dwx/channel-plan.js';
import { FakeDwr } from '../driver/fake/fake-dwr.js';
import { OP } from '../driver/dwx/frame.js';

const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function rig(options = {}) {
  const fake = new FakeDwr(options);
  await fake.start('127.0.0.1');
  const adapter = createMonitoringAdapter({ id: 'net:127.0.0.1', config: { host: '127.0.0.1', tcpPort: fake.tcpPort, udpPort: fake.udpPort } });
  const state = {};
  adapter.onState = (key, value) => {
    state[key] = value;
  };
  adapter.onWarnings = () => {};
  return { fake, adapter, state };
}

const until = async (check, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await delay(50);
  }
  return check();
};

test('a receiver that stops answering, with its connection still open, shows offline and comes back', async () => {
  const { fake, adapter, state } = await rig();
  try {
    await adapter.open();
    assert.equal(state.connection.connected, true);
    fake.silent = true;
    assert.ok(await until(() => state.connection.connected === false, 12_000), 'reported offline');
    fake.silent = false;
    assert.ok(await until(() => state.connection.connected === true, 8000), 'reconnected');
  } finally {
    await adapter.close();
    await fake.stop();
  }
});

test('changes sent together each land: one does not undo another', async () => {
  const { fake, adapter } = await rig();
  try {
    await adapter.open();
    await Promise.all([
      adapter.setProperty({ propertyId: 'antennaAttA', value: '6 dB' }),
      adapter.setProperty({ propertyId: 'antennaAttB', value: '9 dB' }),
      adapter.setProperty({ propertyId: 'antennaAttC', value: '12 dB' }),
    ]);
    assert.deepEqual(fake.antennaAtt.slice(0, 3), [6, 9, 12]);
  } finally {
    await adapter.close();
    await fake.stop();
  }
});

test('a first connection that fails part-way leaves no session behind', async () => {
  const fake = new FakeDwr();
  await fake.start('127.0.0.1');
  const read = fake.read.bind(fake);
  let once = true;
  fake.read = (frame) => {
    const out = read(frame);
    if (once && frame.op === OP.destination) {
      once = false;
      setImmediate(() => fake.dropSessions());
    }
    return out;
  };
  const adapter = createMonitoringAdapter({ id: 'net:127.0.0.1', config: { host: '127.0.0.1', tcpPort: fake.tcpPort, udpPort: fake.udpPort } });
  try {
    await assert.rejects(adapter.open());
    await delay(2500); // past the first reconnect step
    assert.equal(fake.sockets.size, 0);
  } finally {
    await adapter.close();
    await fake.stop();
  }
});

test('an empty or wrong-typed value is refused and nothing is written', async () => {
  const { fake, adapter } = await rig();
  try {
    await adapter.open();
    fake.writes.length = 0;
    const cases = [
      ['frequency', null, 1],
      ['frequency', '', 1],
      ['frequency', true, 1],
      ['presetChannel', null, 1],
      ['txAtt', null, 1],
      ['txInput', null, 1],
      ['wordSync', null],
      ['wordSync', 1],
      ['deviceName', 5],
      ['antennaAttA', '7 dB'],
    ];
    for (const [propertyId, value, channelIndex] of cases) {
      await assert.rejects(adapter.setProperty({ propertyId, value, channelIndex }), (err) => err.status === 400, `${propertyId} = ${JSON.stringify(value)}`);
    }
    assert.equal(fake.writes.length, 0);
  } finally {
    await adapter.close();
    await fake.stop();
  }
});

test("every key a model's card shows is one that model reports", async () => {
  const binds = (node, out = new Set()) => {
    if (Array.isArray(node)) node.forEach((n) => binds(n, out));
    else if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        if (k === 'bind' && typeof v === 'string') out.add(v);
        else binds(v, out);
      }
    }
    return out;
  };
  for (const [modelCode, destination] of SIMULATED) {
    const plan = planFor(modelCode, destination);
    const [bandCode, band] = Object.entries(plan.bands)[0];
    const { fake, adapter, state } = await rig({ modelCode, destination, band: Number(bandCode), bandBlock: band.blockCode });
    try {
      await adapter.open();
      const product = manifest.products.find((p) => p.model.id === MODELS[modelCode].id);
      for (const bind of binds(product.layout)) {
        const key = Object.keys(state).find((k) => bind === k || bind.startsWith(`${k}.`));
        assert.ok(key, `${MODELS[modelCode].name} card binds ${bind}, which it never reports`);
      }
    } finally {
      await adapter.close();
      await fake.stop();
    }
  }
});
