// Every receiver model, in every regional plan, follows the same layout and rules.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SSE_EVENTS } from '@soundbase/plugin-contract';
import { buildSettings, toProperties, traitsOf, bandsInBlock } from '../driver/dwx/settings.js';
import { parseStatus } from '../driver/dwx/status.js';
import { MODELS } from '../driver/dwx/receiver.js';
import { frequencyOf } from '../driver/dwx/channel-plan.js';
import { FakeDwr } from '../driver/fake/fake-dwr.js';
import { productId, shutdownDiscovery } from '../adapter.js';

const PLANS = JSON.parse(readFileSync(new URL('../driver/data/channel-plans.json', import.meta.url), 'utf8'));
const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
const FAMILY_MODELS = { 0: [1, 3], 1: [4], 2: [6], 3: [7] };
const R03D_ONLY = ['diversity', 'monitoringMode', 'suboutSelect', 'outputSwap', 'settingLock', 'networkMode'];
const titleCase = (label) => label.split(' ').every((w) => !/^[a-z]/.test(w));

/** Every (model, destination) pair the channel plans hold. */
function cases() {
  const out = [];
  for (const [key, plan] of Object.entries(PLANS)) {
    const [family, destination] = key.split(':').map(Number);
    for (const modelCode of FAMILY_MODELS[family]) out.push({ modelCode, destination, plan });
  }
  return out;
}

function settingsFor({ modelCode, destination, plan }) {
  const [firstBand, b] = Object.entries(plan.bands)[0];
  const fake = new FakeDwr({ modelCode, destination, band: Number(firstBand), bandBlock: b.blockCode });
  const status = parseStatus(fake.statusPayload());
  return buildSettings({ identity: { modelCode }, plan, status });
}

test('every model and plan follows the settings rules', () => {
  const seen = new Set();
  for (const c of cases()) {
    const where = `${MODELS[c.modelCode].name} ${c.plan.destination}`;
    const t = traitsOf(c.modelCode);
    const settings = settingsFor(c);
    const props = toProperties(settings);
    const ids = new Set(props.map((p) => p.id));
    seen.add(c.modelCode);

    for (const p of props) assert.ok(titleCase(p.label), `${where}: "${p.label}" is not Title Case`);

    // top of each channel tab: Frequency | name, Preset | Band
    const top = props.filter((p) => p.scope === 'channel' && !p.group).map((p) => p.id);
    assert.deepEqual(top.slice(0, 3), ['frequency', 'channelName', 'preset'], where);
    const nameLabel = props.find((p) => p.id === 'channelName').label;
    assert.equal(nameLabel, t.channelLabel ? 'Channel Label' : 'Transmitter Name', where);
    assert.equal(ids.has('txName'), t.channelLabel, `${where}: a separate transmitter name only where the channel has its own label`);

    // bands follow the band block, per channel or for the whole unit
    const bandRows = props.filter((p) => p.scope === 'channel' && /^band\d*$/.test(p.id));
    if (t.band === 'channel') {
      assert.deepEqual(top.slice(3), bandRows.map((p) => p.id), `${where}: band rows sit beside Preset`);
      const blocks = new Set(Object.values(c.plan.bands).map((b) => b.blockCode));
      assert.equal(bandRows.length, blocks.size, where);
      for (const row of bandRows) {
        const blockCode = blocks.size > 1 ? Number(row.id.slice(4)) : [...blocks][0];
        const names = bandsInBlock(c.plan, blockCode).map((code) => c.plan.bands[code].name);
        assert.deepEqual(row.value.options.map((o) => o.replace(/ \([^)]*MHz\)$/, '')), names, `${where}: ${row.id} lists its block's bands only`);
        if (blocks.size > 1) assert.equal(row.visibleWhen?.property, 'bandBlock', where);
      }
      assert.equal(ids.has('bandBlock'), t.bandBlock && blocks.size > 1, where);
    } else {
      assert.equal(bandRows.length, 0, where);
      assert.ok(props.some((p) => p.id === 'band' && p.scope === 'device' && p.group === 'rf'), `${where}: one band for the unit`);
      assert.ok(!ids.has('bandBlock'), where);
    }

    // presets: Group | Channel on their own row
    assert.deepEqual(props.filter((p) => p.scope === 'channel' && p.group === 'rf').map((p) => p.id), ['group', 'presetChannel'], where);

    // antennas: Diversity | Antenna Power first, then attenuation A.. in order
    const ant = props.filter((p) => p.group === 'antennas').map((p) => p.id);
    const att = ['antennaAttA', 'antennaAttB', 'antennaAttC', 'antennaAttD'].slice(0, t.antennas);
    // two per row: Diversity | Antenna Power, then A | B (C | D); without Diversity, A | B first and Antenna Power after
    const expected = t.r03dOnly ? ['diversity', ...(t.antennaPower ? ['antennaPower'] : []), ...att] : [...att, ...(t.antennaPower ? ['antennaPower'] : [])];
    assert.deepEqual(ant, expected, where);
    if (t.antennas === 4) assert.deepEqual(props.find((p) => p.id === 'antennaAttC').visibleWhen, { property: 'diversity', in: ['4 Antennas'] });

    // model-specific settings appear exactly where the model has them
    const expect = { codecMode: t.codecMode, outputLevel: t.analogOutput, unbalancedAtt: t.unbalancedAtt, groundLift: t.groundLift, antennaPower: t.antennaPower, wordSync: t.wordSync, qlSensitivity: t.qlSensitivity };
    for (const [id, has] of Object.entries(expect)) assert.equal(ids.has(id), has, `${where}: ${id}`);
    for (const id of R03D_ONLY) assert.equal(ids.has(id), t.r03dOnly, `${where}: ${id}`);

    // shared rules
    assert.equal(props.find((p) => p.id === 'rfRemote').value.type, 'boolean', where);
    assert.ok(props.find((p) => p.id === 'txPower').value.options.every((o) => /^(Low|Mid|High|Mid\+) \(\d+ mW\)$/.test(o)), where);
    if (t.codecMode) assert.ok(props.find((p) => p.id === 'codecMode').value.options.every((o) => /^Mode \d – /.test(o)), where);
    for (const id of ['preset', 'ipAddress', 'ipMode']) assert.equal(props.find((p) => p.id === id).access, 'readOnly', where);
  }
  assert.deepEqual([...seen].sort(), [1, 3, 4, 6, 7]);
});

test('every product uses the same card identity and labels, minus cells it cannot fill', () => {
  assert.deepEqual(manifest.products.map((p) => p.deviceTypeId).sort(), Object.values(MODELS).map((m) => productId(m.id)).sort());
  for (const p of manifest.products) {
    const code = Number(Object.entries(MODELS).find(([, m]) => productId(m.id) === p.deviceTypeId)[0]);
    const t = traitsOf(code);
    // each receiver is presented as itself
    assert.deepEqual([p.manufacturer.id, p.manufacturer.name, p.model.id, p.model.name], ['sony', 'Sony', MODELS[code].id, MODELS[code].name], p.deviceTypeId);
    assert.equal(p.model.displayName, `Sony ${MODELS[code].name}`);
    assert.deepEqual(p.family, { id: 'sony-dwx', name: 'DWX' });
    const meters = p.layout.channel.filter((n) => n.type === 'meter').map((n) => n.label);
    assert.deepEqual(new Set(meters), new Set(['RF A', 'RF B', 'AF', 'Q']));
    for (const n of [...p.layout.channel, ...p.layout.device]) if (n.label) assert.ok(titleCase(n.label), `${p.deviceTypeId}: "${n.label}"`);
    // the footer reads gauge first, then the word
    const footer = p.layout.channel.filter((n) => n.type === 'battery' || n.region === 'footer');
    assert.deepEqual(footer.map((n) => n.type), ['battery', 'text'], p.deviceTypeId);
    assert.equal(footer[0].label, undefined);
    assert.equal(footer[1].text, 'Battery');
    const binds = new Set(p.layout.channel.map((n) => n.bind));
    assert.equal(binds.has('x.sony-dwx.codecMode'), t.codecMode, p.deviceTypeId);
    assert.equal(binds.has('x.sony-dwx.outputLevel'), t.analogOutput, p.deviceTypeId);
    for (const b of ['x.sony-dwx.groupChannel', 'x.sony-dwx.txName', 'x.sony-dwx.band', 'battery', 'frequency']) assert.ok(binds.has(b), `${p.deviceTypeId}: ${b}`);
  }
});

// --- through the real shell, one receiver of each model --------------------------------

const handle = await (await import('../main.js')).default;
test.after(async () => {
  await shutdownDiscovery();
  await handle.close();
});

const request = async (method, path, body) => {
  const res = await fetch(`${handle.url}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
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

const latest = (s, id, key) =>
  s.records.filter((r) => r.event === SSE_EVENTS.DEVICE_STATE && r.data.deviceId === id).flatMap((r) => r.data.patches).filter((p) => p.key === key).at(-1)?.value;

const waitFor = async (predicate, timeoutMs = 4000, what = 'condition') => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = await predicate();
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};

const SAMPLES = [
  { modelCode: 1, key: '0:29' },
  { modelCode: 3, key: '0:23' },
  { modelCode: 4, key: '1:30' },
  { modelCode: 6, key: '2:110' },
  { modelCode: 7, key: '3:58' },
];

for (const [n, sample] of SAMPLES.entries()) {
  const model = MODELS[sample.modelCode];
  test(`a ${model.name} opens with its rules and takes writes through the shell`, async () => {
    const plan = PLANS[sample.key];
    const destination = Number(sample.key.split(':')[1]);
    const [firstBand, fb] = Object.entries(plan.bands)[0];
    const band = Number(firstBand);
    const fake = await new FakeDwr({ modelCode: sample.modelCode, destination, band, bandBlock: fb.blockCode }).start();
    const firstCh = plan.bands[firstBand].groups['0'].ch;
    for (const c of fake.channels) c.number = firstCh[Math.min(10, firstCh.length - 1)][0];
    const t = traitsOf(sample.modelCode);
    const stream = await openEvents();
    const id = `net:127.0.1.${n + 1}`;
    const path = `/devices/${encodeURIComponent(id)}`;
    const cmd = (propertyId, value, channelIndex) =>
      request('POST', `${path}/commands`, { requestId: `m-${Math.random().toString(36).slice(2)}`, propertyId, value, ...(channelIndex ? { channelIndex } : {}) });
    try {
      const added = await request('POST', '/devices', { id, product: productId(model.id), config: { host: '127.0.0.1', udpPort: fake.udpPort, tcpPort: fake.tcpPort } });
      assert.ok([200, 201].includes(added.status), JSON.stringify(added.body));
      const row = await waitFor(async () => {
        const d = (await request('GET', '/devices')).body.devices.find((x) => x.id === id);
        return d?.status.status === 'ok' ? d : null;
      }, 15_000, 'the receiver to open');
      const props = new Map(row.properties.map((p) => [p.id, p]));
      assert.equal(row.channelCount, 2);

      // the card's keys arrive for every model
      const meters = await waitFor(() => latest(stream, id, 'meters'), 4000, 'meters');
      assert.equal(typeof meters.channels[1].rf1, 'number');
      assert.equal(typeof meters.channels[1].lqi, 'number');
      await waitFor(() => latest(stream, id, 'x.sony-dwx.groupChannel')?.channels?.[1], 4000, 'preset');
      assert.equal(latest(stream, id, 'x.sony-dwx.band').channels[1].replace(/ \([^)]*MHz\)$/, ''), plan.bands[firstBand].name);
      assert.equal(latest(stream, id, 'x.sony-dwx.txName').channels[1], 'TX 1');
      assert.equal(latest(stream, id, 'deviceProperties').model, model.name);
      assert.equal(latest(stream, id, 'x.sony-dwx.model'), model.name);

      // the channel's name: its own label on the R03D, its transmitter's name elsewhere
      assert.equal(latest(stream, id, 'channelName').channels[1], t.channelLabel ? 'CH1' : 'TX 1');
      await cmd('channelName', 'LEAD', 1);
      await waitFor(() => latest(stream, id, 'channelName')?.channels?.[1] === 'LEAD', 4000, 'channel name');
      assert.equal(t.channelLabel ? fake.channels[0].label : fake.channels[0].tx.name, 'LEAD');

      // a frequency inside the current band, and the preset that names it
      const target = firstCh[Math.min(20, firstCh.length - 1)];
      await cmd('frequency', target[1] / 1000, 2);
      await waitFor(() => latest(stream, id, 'frequency')?.channels?.[2] === target[1] / 1000, 4000, 'frequency');
      assert.equal(latest(stream, id, 'x.sony-dwx.groupChannel').channels[2], `${plan.bands[firstBand].groups['0'].name}-${target[0]}`);
      assert.equal(frequencyOf(plan, fake.channels[1].band, fake.channels[1].group, fake.channels[1].number), target[1] / 1000);

      // band: per channel within the block, or one for the unit
      const inBlock = bandsInBlock(plan, fb.blockCode).filter((b) => b !== band);
      if (t.band === 'channel') {
        const rowId = [...props.keys()].find((k) => /^band\d*$/.test(k) && props.get(k).scope === 'channel' && (!props.get(k).visibleWhen || props.get(k).visibleWhen.in.includes(fb.block)));
        if (inBlock.length) {
          const label = props.get(rowId).value.options.find((o) => o.startsWith(`${plan.bands[inBlock[0]].name} `));
          await cmd(rowId, label, 1);
          await waitFor(() => fake.channels[0].band === inBlock[0], 4000, 'band select');
        }
      } else {
        assert.equal(props.get('band').scope, 'device');
      }

      // shared toggles and model-specific settings
      await cmd('rfRemote', false, 2);
      await waitFor(() => latest(stream, id, 'x.sony-dwx.rfRemote')?.channels?.[2] === false, 4000, 'Cross Remote');
      for (const idx of R03D_ONLY) assert.equal(props.has(idx), t.r03dOnly, `${model.name}: ${idx}`);
      if (t.codecMode) {
        await cmd('codecMode', 'Mode 2 – Low Latency', 1);
        await waitFor(() => latest(stream, id, 'x.sony-dwx.codecMode')?.channels?.[1] === 'Mode 2 – Low Latency', 4000, 'codec mode');
      } else {
        assert.equal((await cmd('codecMode', 'Mode 2 – Low Latency', 1)).status, 400);
      }
      await cmd('antennaAttB', props.get('antennaAttB').value.options.at(-1));
      await waitFor(() => latest(stream, id, 'x.sony-dwx.antennaAttB') === props.get('antennaAttB').value.options.at(-1), 4000, 'antenna B attenuation');
    } finally {
      await request('DELETE', path);
      stream.close();
      await fake.stop();
    }
  });
}
