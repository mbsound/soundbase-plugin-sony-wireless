// The adapter through the real shell over HTTP, against a simulated receiver.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SSE_EVENTS } from '@soundbase/plugin-contract';
import { PRODUCTS, productId, discoverDevices, shutdownDiscovery, SIM_DEVICE_ID } from '../adapter.js';
import { FakeDwr } from '../driver/fake/fake-dwr.js';
import { planFor, frequencyOf, nearestChannel } from '../driver/dwx/channel-plan.js';

const plan = planFor(7, 145);

const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const handle = await (await import('../main.js')).default;

const request = async (method, path, body) => {
  const res = await fetch(`${handle.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

async function openEvents() {
  const controller = new AbortController();
  const res = await fetch(`${handle.url}/events`, { signal: controller.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const records = [];
  let buffer = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (frame.startsWith(':')) continue;
          const event = /^event: (.*)$/m.exec(frame)?.[1];
          const data = /^data: (.*)$/m.exec(frame)?.[1];
          records.push({ event, data: data ? JSON.parse(data) : null });
        }
      }
    } catch {}
  })();
  return { records, close: () => controller.abort() };
}

const waitFor = async (predicate, timeoutMs = 4000, what = 'condition') => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = await predicate();
    if (hit) return hit;
    await delay(25);
  }
  throw new Error(`timed out waiting for ${what}`);
};

const latest = (s, id, key) =>
  s.records
    .filter((r) => r.event === SSE_EVENTS.DEVICE_STATE && r.data.deviceId === id)
    .flatMap((r) => r.data.patches)
    .filter((p) => p.key === key)
    .at(-1)?.value;

test.after(async () => {
  await shutdownDiscovery();
  await handle.close();
});

test('every product the adapter can announce is declared in the manifest, and nothing else', () => {
  assert.deepEqual(manifest.products.map((p) => p.deviceTypeId).sort(), [...PRODUCTS].sort());
  for (const p of manifest.products) {
    assert.equal(p.manufacturer.id, 'sony');
    assert.equal(p.model.id, p.deviceTypeId.split('/')[1]);
    assert.match(p.model.displayName, /^Sony DWR-/);
    assert.equal(p.traits.channelCount, 2);
  }
});

test('the simulated receivers, one of each model, appear only when asked for', async () => {
  const off = await discoverDevices({ simulate: false, broadcast: false });
  assert.equal(off.length, 0);
  const on = await discoverDevices({ simulate: true, broadcast: false });
  assert.deepEqual(on.map((d) => d.product).sort(), [...PRODUCTS].sort());
  assert.ok(on.some((d) => d.id === SIM_DEVICE_ID));
  assert.ok(on.every((d) => d.id.startsWith('sim:') && d.name.endsWith('(simulated)')));
  assert.equal(new Set(on.map((d) => d.transport.host)).size, on.length); // one address each, or the host refuses the second
  await discoverDevices({ simulate: false, broadcast: false });
});

test('a receiver reports meters, names and frequencies, and takes writes', async () => {
  const fake = await new FakeDwr({ modelCode: 7, destination: 145 }).start();
  const stream = await openEvents();
  const id = 'net:127.0.0.1';
  const path = `/devices/${encodeURIComponent(id)}`;
  const cmd = (propertyId, value, channelIndex) =>
    request('POST', `${path}/commands`, { requestId: `t-${Math.random().toString(36).slice(2)}`, propertyId, value, ...(channelIndex ? { channelIndex } : {}) });
  try {
    const added = await request('POST', '/devices', {
      id,
      product: productId('dwr-r03d'),
      config: { host: '127.0.0.1', udpPort: fake.udpPort, tcpPort: fake.tcpPort },
    });
    assert.ok([200, 201].includes(added.status), JSON.stringify(added.body));
    const row = await waitFor(async () => {
      const d = (await request('GET', '/devices')).body.devices.find((x) => x.id === id);
      return d?.status.status === 'ok' ? d : null;
    }, 15_000, 'the receiver to open');
    assert.equal(row.channelCount, 2);
    const props = new Map(row.properties.map((p) => [p.id, p]));
    for (const p of ['deviceName', 'channelName', 'frequency', 'preset', 'band29', 'band144', 'group', 'presetChannel', 'txPower', 'txAtt', 'txInput',
      'bandBlock', 'diversity', 'antennaAttA', 'antennaAttD', 'qlSensitivity', 'delayAdjust', 'monitoringMode', 'suboutSelect', 'outputSwap', 'ipAddress', 'networkMode']) assert.ok(props.has(p), p);
    assert.equal(props.get('frequency').value.min, 470.125);
    // every label in Title Case
    for (const p of row.properties) assert.ok(p.label.split(' ').every((w) => !/^[a-z]/.test(w)), `"${p.label}" is not Title Case`);
    assert.ok(row.propertyGroups.every((g) => g.collapsed === true), 'every settings section starts collapsed');
    assert.equal(props.get('preset').access, 'readOnly');
    const antennas = row.properties.filter((p) => p.group === 'antennas').map((p) => p.id);
    assert.deepEqual(antennas, ['diversity', 'antennaPower', 'antennaAttA', 'antennaAttB', 'antennaAttC', 'antennaAttD']);
    assert.deepEqual(props.get('antennaAttC').visibleWhen, { property: 'diversity', in: ['4 Antennas'] });
    assert.equal(props.get('antennaAttA').visibleWhen, undefined);
    assert.equal(props.get('ipAddress').access, 'readOnly');
    assert.deepEqual(props.get('codecMode').value.options, ['Mode 1 – Backwards Compatibility', 'Mode 2 – Low Latency', 'Mode 3 – Interference-Hardened', 'Mode 4 – High Definition']);
    assert.deepEqual(props.get('txPower').value.options, ['Low (2 mW)', 'Mid (10 mW)', 'High (25 mW)']);
    assert.deepEqual(props.get('antennaAttA').value.options, ['0 dB', '3 dB', '6 dB', '9 dB', '12 dB']);
    // a channel's bands are those of the unit's band block: one Band row per block, shown while it is selected
    assert.deepEqual(props.get('band29').visibleWhen, { property: 'bandBlock', in: ['TV14-25'] });
    assert.deepEqual(props.get('band29').value.options, ['TV14-17 (470.125–493.875 MHz)', 'TV18-21 (494.125–517.875 MHz)', 'TV22-25 (518.125–541.875 MHz)']);
    assert.ok(props.get('band144').value.options.every((o) => /^TV(2[6-9]|3)/.test(o)));
    // Frequency | Channel Label, Preset | Band, then Group | Channel on their own row
    assert.deepEqual(row.properties.filter((p) => p.scope === 'channel' && (!p.group || p.group === 'rf')).map((p) => p.id), ['frequency', 'channelName', 'preset', 'band144', 'band29', 'group', 'presetChannel']);
    assert.equal(props.get('rfRemote').value.type, 'boolean');

    await waitFor(() => latest(stream, id, 'frequency')?.channels?.[2] === frequencyOf(plan, 25, 0, 52), 4000, 'frequency');
    assert.equal(latest(stream, id, 'channelName').channels[1], 'CH1');
    assert.equal(latest(stream, id, 'deviceName'), 'DWR SIM');
    assert.equal(latest(stream, id, 'x.sony-dwx.groupChannel').channels[1], '00-40');
    assert.equal(latest(stream, id, 'x.sony-dwx.region'), 'north-america (W)');
    const meters = await waitFor(() => latest(stream, id, 'meters'), 4000, 'meters');
    assert.equal(meters.channels[1].rf1, 52 - 113);
    assert.equal(meters.channels[1].af, -20);
    assert.equal(meters.channels[1].txOn, true);
    assert.equal(latest(stream, id, 'battery').channels[1].percent, 80);
    assert.equal(meters.channels[1].lqi, 64); // QL 5000
    assert.equal(meters.channels[1].qual, 3);
    assert.equal(latest(stream, id, 'transmitterInfo').channels[1].powerLevel, 10);
    assert.equal(latest(stream, id, 'channelStatus').channels[1].rfIntDet, 'NONE');
    assert.equal(latest(stream, id, 'deviceProperties').model, 'DWR-R03D');
    assert.equal(latest(stream, id, 'x.sony-dwx.model'), 'DWR-R03D');
    fake.channels[0].ql = 5100;
    await waitFor(() => latest(stream, id, 'meters')?.channels?.[1]?.lqi === 100, 4000, 'full link quality');
    assert.equal(latest(stream, id, 'meters').channels[1].qual, 5);

    await cmd('frequency', 475.875, 1);
    await waitFor(() => latest(stream, id, 'x.sony-dwx.groupChannel')?.channels?.[1] === '00-46', 4000, 'preset follows the frequency');
    assert.equal((await cmd('frequency', 512.33, 1)).status, 202);
    const target = nearestChannel(plan, 26, 512.33);
    await waitFor(() => latest(stream, id, 'frequency')?.channels?.[1] === target.mhz, 4000, 'the new frequency');
    assert.equal(fake.channels[0].band, 26);
    assert.ok(Math.abs(target.mhz - 512.33) <= 0.0625);

    await cmd('channelName', 'LEAD VOX', 2);
    await waitFor(() => latest(stream, id, 'channelName')?.channels?.[2] === 'LEAD VOX', 4000, 'channel label');

    assert.equal(latest(stream, id, 'x.sony-dwx.groupChannel').channels[1], `00-${target.channel}`);
    assert.equal(latest(stream, id, 'x.sony-dwx.txPowerMode').channels[1], 'Mid (10 mW)');
    await cmd('txPower', 'High (25 mW)', 1);
    await waitFor(() => latest(stream, id, 'x.sony-dwx.txPower')?.channels?.[1] === 'High (25 mW)', 4000, 'RF power');
    assert.equal(fake.channels[0].tx.power, 0x4019);

    await cmd('txAtt', 13, 2); // snapped to the 3 dB grid
    await waitFor(() => latest(stream, id, 'x.sony-dwx.txAtt')?.channels?.[2] === 12, 4000, 'attenuation');

    await cmd('codecMode', 'Mode 3 – Interference-Hardened', 1);
    await waitFor(() => latest(stream, id, 'x.sony-dwx.codecMode')?.channels?.[1] === 'Mode 3 – Interference-Hardened', 4000, 'codec mode');

    // presets: choosing a group moves to its channel nearest the current frequency; a channel number snaps to the group's channels
    const g1 = Object.entries(plan.bands['25'].groups).find(([, g]) => g.name !== '00');
    assert.equal((await cmd('band144', 'TV26-29 (542.125–565.875 MHz)', 2)).status, 409); // not in the selected block
    await cmd('band29', 'TV14-17 (470.125–493.875 MHz)', 2);
    await waitFor(() => fake.channels[1].band === 25 && fake.channels[1].number === 0, 4000, 'band select');
    await cmd('group', g1[1].name, 2);
    await waitFor(() => latest(stream, id, 'x.sony-dwx.group')?.channels?.[2] === g1[1].name, 4000, 'group');
    assert.equal(fake.channels[1].group, Number(g1[0]));
    const second = g1[1].ch[1];
    await cmd('presetChannel', second[0], 2);
    await waitFor(() => latest(stream, id, 'frequency')?.channels?.[2] === second[1] / 1000, 4000, 'preset channel');
    assert.equal(latest(stream, id, 'x.sony-dwx.groupChannel').channels[2], `${g1[1].name}-${second[0]}`);
    // a frequency that is in the current group stays in it
    await cmd('frequency', g1[1].ch[0][1] / 1000, 2);
    await waitFor(() => fake.channels[1].number === g1[1].ch[0][0] && fake.channels[1].group === Number(g1[0]), 4000, 'frequency within group');

    await cmd('antennaAttC', '6 dB');
    await waitFor(() => latest(stream, id, 'x.sony-dwx.antennaAttC') === '6 dB', 4000, 'antenna C attenuation');
    assert.deepEqual(fake.antennaAtt, [0, 0, 6, 0]);
    await cmd('rfRemote', false, 1);
    await waitFor(() => latest(stream, id, 'x.sony-dwx.rfRemote')?.channels?.[1] === false, 4000, 'Cross Remote off');
    await cmd('delayAdjust', true);
    await waitFor(() => latest(stream, id, 'x.sony-dwx.delayAdjust') === true, 4000, 'delay adjust');
    await cmd('diversity', '4 Antennas');
    await waitFor(() => latest(stream, id, 'meters')?.channels?.[1]?.rf3 !== undefined, 4000, 'four RF meters');
    await cmd('txInput', 'Line +4 dBu', 1);
    await waitFor(() => latest(stream, id, 'x.sony-dwx.txInput')?.channels?.[1] === 'Line +4 dBu', 4000, 'input level');
    assert.equal((await cmd('ipAddress', '192.0.2.9')).status, 400);

    await cmd('wordSync', 'External');
    await waitFor(() => latest(stream, id, 'x.sony-dwx.wordSync') === 'External', 4000, 'word sync');

    fake.channels[1].tx.present = false;
    await waitFor(() => latest(stream, id, 'meters')?.channels?.[2]?.txOn === false, 4000, 'transmitter gone');
    assert.equal(latest(stream, id, 'transmitterInfo').channels[2].powerLevel, 255);
    const refused = await cmd('txName', 'X', 2);
    assert.equal(refused.status, 409); // no transmitter linked: refused at once
  } finally {
    await request('DELETE', path);
    stream.close();
    await fake.stop();
  }
});

test('a lost session shows offline and recovers', async () => {
  const fake = await new FakeDwr().start();
  const stream = await openEvents();
  const id = 'net:127.0.0.2';
  const path = `/devices/${encodeURIComponent(id)}`;
  try {
    await request('POST', '/devices', { id, product: productId('dwr-r03d'), config: { host: '127.0.0.1', udpPort: fake.udpPort, tcpPort: fake.tcpPort } });
    await waitFor(() => latest(stream, id, 'connection')?.connected === true, 15_000, 'connected');
    fake.dropSessions();
    await waitFor(() => latest(stream, id, 'connection')?.connected === false, 4000, 'offline');
    await waitFor(() => latest(stream, id, 'connection')?.connected === true, 8000, 'reconnected');
  } finally {
    await request('DELETE', path);
    stream.close();
    await fake.stop();
  }
});

test('a receiver on older firmware (V2 status) shows meters and takes writes', async () => {
  const fake = await new FakeDwr({ modelCode: 3, destination: 23, format: 2 }).start();
  for (const c of fake.channels) c.band = 17; // U30, TV30-33
  const oldPlan = planFor(3, 23);
  const stream = await openEvents();
  const id = 'net:127.0.0.3';
  const path = `/devices/${encodeURIComponent(id)}`;
  const cmd = (propertyId, value, channelIndex) =>
    request('POST', `${path}/commands`, { requestId: `t-${Math.random().toString(36).slice(2)}`, propertyId, value, ...(channelIndex ? { channelIndex } : {}) });
  try {
    await request('POST', '/devices', { id, product: productId('dwr-r02d'), config: { host: '127.0.0.1', udpPort: fake.udpPort, tcpPort: fake.tcpPort } });
    await waitFor(() => latest(stream, id, 'connection')?.connected === true, 15_000, 'connected');
    const meters = await waitFor(() => latest(stream, id, 'meters'), 4000, 'meters');
    assert.equal(meters.channels[1].rf1, 52 - 113);
    assert.equal(meters.channels[1].rf2, 48 - 113);
    assert.equal(meters.channels[1].af, -20);
    assert.equal(meters.channels[1].rf3, undefined);
    assert.equal(latest(stream, id, 'frequency').channels[1], frequencyOf(oldPlan, 17, 0, 40));
    assert.equal(latest(stream, id, 'x.sony-dwx.codecMode'), undefined); // the DWR-R02D has no codec modes
    assert.equal(latest(stream, id, 'deviceName'), 'DWR SIM');
    assert.equal(latest(stream, id, 'x.sony-dwx.region'), 'north-america (U30)');

    // one band for the whole unit: a frequency stays inside it (600 MHz clamps to the top of TV30-33)
    const target = nearestChannel(oldPlan, 17, 600.0);
    await cmd('frequency', 600.0, 2);
    await waitFor(() => latest(stream, id, 'frequency')?.channels?.[2] === target.mhz, 4000, 'retuned');
    assert.equal(target.mhz, 589.875);
    assert.equal(fake.channels[1].band, 17);
    await cmd('outputLevel', 'Mic', 1);
    await waitFor(() => latest(stream, id, 'x.sony-dwx.outputLevel')?.channels?.[1] === 'Mic', 4000, 'output level');
  } finally {
    await request('DELETE', path);
    stream.close();
    await fake.stop();
  }
});

test('each simulated receiver opens and fills its card', async () => {
  // as in SoundBase, the setting is saved in the plugin's config, which the shell's own discovery reads
  assert.ok([200, 204].includes((await request('PUT', '/config', { values: { simulate: true, broadcast: false } })).status));
  const sims = await discoverDevices({ simulate: true, broadcast: false });
  const stream = await openEvents();
  try {
    for (const d of sims) {
      const path = `/devices/${encodeURIComponent(d.id)}`;
      const added = await request('POST', '/devices', { id: d.id, product: d.product, config: {} });
      assert.ok([200, 201].includes(added.status), `${d.id}: ${JSON.stringify(added.body)}`);
      await waitFor(async () => (await request('GET', '/devices')).body.devices.find((x) => x.id === d.id)?.status.status === 'ok', 15_000, `${d.id} to open`);
      await waitFor(() => latest(stream, d.id, 'frequency')?.channels?.[1] > 0, 4000, `${d.id} frequency`);
      const meters = await waitFor(() => latest(stream, d.id, 'meters'), 4000, `${d.id} meters`);
      assert.equal(meters.channels[1].txOn, true, d.id);
      assert.match(latest(stream, d.id, 'x.sony-dwx.groupChannel').channels[1], /^\S+-\d+$/, d.id);
      assert.ok(latest(stream, d.id, 'x.sony-dwx.band').channels[1], d.id);
      await request('DELETE', path);
    }
  } finally {
    stream.close();
    await request('PUT', '/config', { values: { simulate: false, broadcast: false } });
    await discoverDevices({ simulate: false, broadcast: false });
  }
});
